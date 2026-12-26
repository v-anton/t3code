import type {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { pendingGuestMessageCount, type ThreadGuestShare } from "@t3tools/contracts/guestShare";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type {
  WorkflowCounts,
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunsSnapshot,
  WorkflowRunsSubscribeInput,
} from "@t3tools/contracts/workflow";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { LinkRequestItem } from "../linkRequest.ts";
import { type EnvironmentRpcInput, request } from "../rpc/client.ts";
import { arrayElementsEqual } from "./entities.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";
import { sameData } from "./sameData.ts";
import {
  derivePendingThreadRequests,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "./threadRequests.ts";
import type { AskingThread, AskingThreadParent } from "./threadShell.ts";

/** The queue's sections, in the order it lists them. */
const NEEDS_YOU_SECTIONS = [
  "approvals",
  "questions",
  "workflows",
  "guests",
  // On an environment this client is not connected to: shown, but it takes no answer.
  "unreachable",
] as const;
export type NeedsYouSection = (typeof NEEDS_YOU_SECTIONS)[number];

interface EntryFields {
  /** The same for as long as the entry waits, also once its body is read. */
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly section: NeedsYouSection;
  readonly title: string;
  /** When it started to wait, or null when the server does not say. */
  readonly since: string | null;
}

interface ThreadEntryFields extends EntryFields {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parent: AskingThreadParent | null;
}

export type NeedsYouEntry =
  | (ThreadEntryFields & {
      /** A card asks for a secret or a machine link: its body says which. */
      readonly kind: "approval" | "question" | "card";
      readonly requestId: RuntimeRequestId;
    })
  | (ThreadEntryFields & {
      /** Background work that ends once the user acts outside the thread. It can only be opened. */
      readonly kind: "action";
      readonly taskId: string;
      readonly description: string | null;
    })
  | (ThreadEntryFields & { readonly kind: "guest"; readonly count: number })
  | (EntryFields & {
      readonly kind: "workflow-question";
      readonly runId: string;
      readonly question: WorkflowQuestion;
      /** Null when the server lists the question without its run. */
      readonly run: WorkflowRun | null;
    })
  | (EntryFields & {
      readonly kind: "workflow-paused";
      readonly runId: string;
      readonly run: WorkflowRun;
    });

type BodyContent =
  | { readonly kind: "approval"; readonly approval: ThreadPendingApproval }
  | { readonly kind: "question"; readonly question: ThreadPendingUserInput }
  | {
      readonly kind: "secret";
      readonly item: Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
    }
  | { readonly kind: "link"; readonly item: LinkRequestItem }
  | { readonly kind: "guest"; readonly threadId: ThreadId; readonly share: ThreadGuestShare };

/** What the user reads before they answer, for the kinds the list has no room for. */
export type NeedsYouBody = BodyContent & {
  /** When this client had it to show, in epoch ms. */
  readonly readAt: number;
};

const entryId = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);

const waitingSince = (entry: NeedsYouEntry) =>
  entry.since === null ? Number.POSITIVE_INFINITY : Date.parse(entry.since);

/** The queue's order: by section, oldest first, and by id so equal times never swap. */
export const compareNeedsYouEntries = (left: NeedsYouEntry, right: NeedsYouEntry): number => {
  const section =
    NEEDS_YOU_SECTIONS.indexOf(left.section) - NEEDS_YOU_SECTIONS.indexOf(right.section);
  if (section !== 0) return section;
  const leftSince = waitingSince(left);
  const rightSince = waitingSince(right);
  if (leftSince !== rightSince) return leftSince < rightSince ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
};

function threadEntries(
  { environmentId, thread, asks, parent }: AskingThread,
  connected: boolean,
): ReadonlyArray<NeedsYouEntry> {
  const fields = {
    environmentId,
    threadId: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    parent,
  };
  const inSection = (section: NeedsYouSection) => (connected ? section : "unreachable");
  const entries: NeedsYouEntry[] = [];
  for (const { asks: weight, request: asked } of asks) {
    if (asked === null) continue;
    const kind = asked.userOnly === true ? "card" : weight === "approval" ? "approval" : "question";
    entries.push({
      ...fields,
      id: entryId(kind === "card" ? "card" : "request", environmentId, thread.id, asked.id),
      kind,
      section: inSection(kind === "approval" ? "approvals" : "questions"),
      since: DateTime.formatIso(asked.createdAt),
      requestId: asked.id,
    });
  }
  for (const task of thread.pendingBackgroundTasks ?? []) {
    if (task.needsUserAction !== true) continue;
    entries.push({
      ...fields,
      id: entryId("action", environmentId, thread.id, task.taskId),
      kind: "action",
      section: inSection("questions"),
      since: task.needsUserActionAt ?? null,
      taskId: task.taskId,
      description: task.description ?? null,
    });
  }
  const count = thread.pendingGuestMessageCount ?? 0;
  if (count > 0) {
    entries.push({
      ...fields,
      id: entryId("guest", environmentId, thread.id),
      kind: "guest",
      section: inSection("guests"),
      since: thread.guestMessagesSince ?? null,
      count,
    });
  }
  return entries;
}

/** Filters too: a server older than `waiting` sends its whole list. */
function workflowEntries(
  environmentId: EnvironmentId,
  snapshot: WorkflowRunsSnapshot,
  connected: boolean,
): ReadonlyArray<NeedsYouEntry> {
  const section = connected ? "workflows" : "unreachable";
  const runs = new Map(snapshot.runs.map((run) => [run.runId, run]));
  return [
    ...snapshot.questions.map((question) => {
      const run = runs.get(question.runId) ?? null;
      return {
        // A run can ask under one name again, which is another question.
        id: entryId(
          "workflow-question",
          environmentId,
          question.runId,
          question.name,
          question.askedAt,
        ),
        kind: "workflow-question" as const,
        environmentId,
        section,
        title: run?.title ?? question.name,
        since: question.askedAt,
        runId: question.runId,
        question,
        run,
      } as const;
    }),
    ...snapshot.runs.flatMap((run) =>
      run.status === "paused"
        ? [
            {
              id: entryId("workflow-paused", environmentId, run.runId),
              kind: "workflow-paused" as const,
              environmentId,
              section,
              title: run.title,
              since: run.updatedAt,
              runId: run.runId,
              run,
            } as const,
          ]
        : [],
    ),
  ];
}

const NO_ENTRIES: ReadonlyArray<NeedsYouEntry> = Object.freeze([]);

/** `next` with every entry that did not change kept, and `previous` itself when none did. */
function keepUnchanged(
  previous: ReadonlyArray<NeedsYouEntry>,
  next: ReadonlyArray<NeedsYouEntry>,
): ReadonlyArray<NeedsYouEntry> {
  const held = new Map(previous.map((entry) => [entry.id, entry]));
  const kept = next.map((entry) => {
    const before = held.get(entry.id);
    return before !== undefined && sameData(before, entry) ? before : entry;
  });
  return arrayElementsEqual(previous, kept) ? previous : kept;
}

/** Holding a key down passes over entries without reading them. */
const BODY_REST = "150 millis";

interface BodyInput {
  readonly threadId: ThreadId;
  /** Absent for a thread's guest messages. */
  readonly requestId?: RuntimeRequestId;
}

function requestBody(
  projection: OrchestrationV2ThreadProjection,
  requestId: RuntimeRequestId,
): BodyContent | null {
  const { approvals, userInputs } = derivePendingThreadRequests(projection);
  const approval = approvals.find((candidate) => candidate.requestId === requestId);
  if (approval !== undefined) return { kind: "approval", approval };
  const question = userInputs.find((candidate) => candidate.requestId === requestId);
  if (question !== undefined) return { kind: "question", question };
  const item = projection.turnItems.find((candidate) => String(candidate.id) === String(requestId));
  if (item?.type === "secret_request") return { kind: "secret", item };
  if (item?.type === "link_request") return { kind: "link", item };
  return null;
}

const readBody = Effect.fn("needsYou.readBody")(function* (
  { threadId, requestId }: BodyInput,
  previous: Option.Option<NeedsYouBody | null>,
) {
  if (Option.isNone(previous)) yield* Effect.sleep(BODY_REST);
  const input: EnvironmentRpcInput<typeof ORCHESTRATION_V2_WS_METHODS.getThreadProjection> =
    requestId === undefined
      ? { threadId, fields: [] }
      : { threadId, fields: ["runtimeRequests", "turnItems"], pendingRequestsOnly: true };
  const projection = yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, input);
  const share = projection.thread.guestShare;
  const before = Option.getOrNull(previous);
  const content =
    requestId !== undefined
      ? requestBody(projection, requestId)
      : share != null && pendingGuestMessageCount(share) > 0
        ? { kind: "guest" as const, threadId, share }
        : null;
  // Read again after a reconnect, an entry that is over keeps showing what it asked.
  if (content === null) return before;
  const body = { ...content, readAt: yield* Clock.currentTimeMillis };
  // One that asks the same has been on screen since it was first read.
  return before !== null && sameData(before, { ...body, readAt: before.readAt }) ? before : body;
});

const NO_BODY = Atom.make(AsyncResult.success<NeedsYouBody | null>(null)).pipe(
  Atom.withLabel("needs-you:no-body"),
);

/** Everything that waits on the user, on every environment, as one list. */
export function createNeedsYouAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly askingThreadsAtom: Atom.Atom<ReadonlyArray<AskingThread>>;
    /** Whether an environment's threads are still to be read, or read again after a cache. */
    readonly threadsLoadingAtom: Atom.Atom<boolean>;
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | null | undefined>;
    /** The enabled environments' configs. */
    readonly serverConfigsAtom: Atom.Atom<
      ReadonlyMap<
        EnvironmentId,
        { readonly settings: Pick<ServerConfig["settings"], "workflowsEnabled"> }
      >
    >;
    readonly workflowCounts: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: typeof WorkflowRunsSubscribeInput.Type;
    }) => Atom.Atom<AsyncResult.AsyncResult<WorkflowCounts, unknown>>;
    readonly workflowsLive: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: typeof WorkflowRunsSubscribeInput.Type;
    }) => Atom.Atom<AsyncResult.AsyncResult<WorkflowRunsSnapshot, unknown>>;
  },
) {
  const isConnected = (get: Atom.AtomContext, environmentId: EnvironmentId) =>
    get(input.connectionPhaseAtom(environmentId)) === "connected";

  const threadEntriesAtom = Atom.make((get): ReadonlyArray<NeedsYouEntry> => {
    const entries = get(input.askingThreadsAtom).flatMap((asking) =>
      threadEntries(asking, isConnected(get, asking.environmentId)),
    );
    const previous = Option.getOrElse(get.self<ReadonlyArray<NeedsYouEntry>>(), () => NO_ENTRIES);
    return keepUnchanged(previous, entries);
  }).pipe(Atom.withLabel("needs-you:thread-entries"));

  // Null until the server has counted. One older than the counts does not have the setting either.
  const waitingInWorkflowsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): number | null => {
      if (get(input.serverConfigsAtom).get(environmentId)?.settings.workflowsEnabled !== true) {
        return 0;
      }
      const counts = get(input.workflowCounts({ environmentId, input: {} }));
      return Option.match(AsyncResult.value(counts), {
        onNone: () => (counts._tag === "Initial" ? null : 0),
        onSome: ({ needsYou }) => needsYou,
      });
    }).pipe(Atom.withLabel(`needs-you:waiting-in-workflows:${environmentId}`)),
  );

  /** How many things wait on the user where this client can answer them. Reads no list of runs. */
  const countAtom = Atom.make((get) => {
    let count = 0;
    for (const entry of get(threadEntriesAtom)) {
      if (entry.section !== "unreachable") count += entry.kind === "guest" ? entry.count : 1;
    }
    for (const environmentId of get(input.serverConfigsAtom).keys()) {
      if (isConnected(get, environmentId)) count += get(waitingInWorkflowsAtom(environmentId)) ?? 0;
    }
    return count;
  }).pipe(Atom.withLabel("needs-you:count"));

  const waitingWorkflows = (environmentId: EnvironmentId) =>
    input.workflowsLive({ environmentId, input: { waiting: true } });

  const workflowListsAtom = Atom.make((get) =>
    [...get(input.serverConfigsAtom).keys()].flatMap((environmentId) => {
      const waiting = get(waitingInWorkflowsAtom(environmentId));
      if (waiting === 0) return [];
      const connected = isConnected(get, environmentId);
      if (waiting === null) {
        return [
          { environmentId, entries: NO_ENTRIES, failed: false, loading: connected, unlisted: 0 },
        ];
      }
      const list = get(waitingWorkflows(environmentId));
      const snapshot = Option.getOrUndefined(AsyncResult.value(list));
      const entries =
        snapshot === undefined ? NO_ENTRIES : workflowEntries(environmentId, snapshot, connected);
      const failed = connected && AsyncResult.isFailure(list) && !list.waiting;
      return [
        {
          environmentId,
          entries,
          failed,
          loading: connected && !failed && snapshot === undefined,
          unlisted:
            connected && snapshot?.unlisted !== undefined
              ? Math.max(0, waiting - entries.length)
              : 0,
        },
      ];
    }),
  ).pipe(Atom.withLabel("needs-you:workflow-lists"));

  /**
   * The queue. Read it only while the queue is open: it subscribes to the workflow lists of the
   * environments that count something waiting.
   */
  const entriesAtom = Atom.make((get): ReadonlyArray<NeedsYouEntry> => {
    const entries = [
      ...get(threadEntriesAtom),
      ...get(workflowListsAtom).flatMap((list) => list.entries),
    ].sort(compareNeedsYouEntries);
    const previous = Option.getOrElse(get.self<ReadonlyArray<NeedsYouEntry>>(), () => NO_ENTRIES);
    return keepUnchanged(previous, entries);
  }).pipe(Atom.withLabel("needs-you:entries"));

  /** Whether threads or workflows are still to be read, so an empty queue may not stay empty. */
  const loadingAtom = Atom.make((get) => {
    const threads = get(input.threadsLoadingAtom);
    return get(workflowListsAtom).some((list) => list.loading) || threads;
  }).pipe(Atom.withLabel("needs-you:loading"));

  /** Where something waits in workflows and the list of it could not be loaded. */
  const failedWorkflowsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const failed = get(workflowListsAtom).flatMap((list) =>
      list.failed ? [list.environmentId] : [],
    );
    const previous = Option.getOrElse(get.self<ReadonlyArray<EnvironmentId>>(), () => failed);
    return arrayElementsEqual(previous, failed) ? previous : failed;
  }).pipe(Atom.withLabel("needs-you:failed-workflows"));

  /** What waits in workflows beyond what an older server lists. The Workflows page has it. */
  const unlistedAtom = Atom.make((get) =>
    get(workflowListsAtom).reduce((sum, list) => sum + list.unlisted, 0),
  ).pipe(Atom.withLabel("needs-you:unlisted"));

  const bodies = createEnvironmentQueryAtomFamily(runtime, {
    label: "needs-you:body",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 0,
    refreshTrigger: ({
      environmentId,
      input: { threadId, requestId },
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: BodyInput;
    }) => {
      // Requests do not change while they wait. Guest messages come and go, and once the last
      // one is handled the entry keeps showing what it said.
      if (requestId !== undefined) return undefined;
      const id = entryId("guest", environmentId, threadId);
      return Atom.make((get): string | null => {
        const entry = get(threadEntriesAtom).find((candidate) => candidate.id === id);
        return entry?.kind === "guest"
          ? `${entry.count} since ${entry.since}`
          : Option.getOrNull(get.self<string | null>());
      });
    },
    execute: (input: BodyInput, _emit, previous: Option.Option<NeedsYouBody | null>) =>
      readBody(input, previous),
  });

  return {
    countAtom,
    entriesAtom,
    loadingAtom,
    failedWorkflowsAtom,
    /** Asks for the lists that failed again. A subscription that failed does not by itself. */
    retryWorkflows: (registry: AtomRegistry.AtomRegistry) => {
      for (const environmentId of registry.get(failedWorkflowsAtom)) {
        registry.refresh(waitingWorkflows(environmentId));
      }
    },
    unlistedAtom,
    /**
     * What the focused entry asks, read once the focus rests on it. Null for an entry whose list
     * row says it all, and for one that was over before it could be read.
     */
    bodyAtom: (entry: NeedsYouEntry) => {
      switch (entry.kind) {
        case "approval":
        case "question":
        case "card":
          return bodies({
            environmentId: entry.environmentId,
            input: { threadId: entry.threadId, requestId: entry.requestId },
          });
        case "guest":
          return bodies({
            environmentId: entry.environmentId,
            input: { threadId: entry.threadId },
          });
        case "action":
        case "workflow-question":
        case "workflow-paused":
          return NO_BODY;
      }
    },
    /**
     * The card after an answer to it. Answering a link card succeeds also when the machine
     * refused: only the card's `linkStatus` says so.
     */
    readLinkCard: createEnvironmentCommand(runtime, {
      label: "needs-you:read-link-card",
      execute: (item: Pick<LinkRequestItem, "id" | "threadId">) =>
        request(ORCHESTRATION_V2_WS_METHODS.getTurnItem, {
          threadId: item.threadId,
          itemId: item.id,
        }).pipe(Effect.map(({ item: card }) => (card?.type === "link_request" ? card : null))),
    }),
  };
}
