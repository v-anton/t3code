import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CAPABILITY_PROFILES_MAX,
  UNREADABLE_CAPABILITY_PROFILE,
  type CapabilityProfiles,
} from "@t3tools/contracts/capabilityProfile";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  capabilityCeilingWithin,
  pathLimit,
  mergeCapabilityProfiles,
  type CapabilityCeiling,
} from "@t3tools/shared/capabilityProfile";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type * as ServerSettingsService from "../serverSettings.ts";

export interface ProfiledCaller {
  readonly ceiling: CapabilityCeiling;
  readonly workspace?:
    | {
        readonly threadId: ThreadId;
        readonly projectId: ProjectId;
        readonly worktreePath: string | null;
      }
    | undefined;
}

export interface CapabilityLimitValue extends ProfiledCaller {
  readonly refused?: Ref.Ref<string | undefined>;
}

export const CapabilityLimit = Context.Reference<CapabilityLimitValue | undefined>(
  "t3/orchestration-v2/CapabilityLimit",
  { defaultValue: () => undefined },
);

export const alsoWithinProfiles =
  (profiles: CapabilityProfiles | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    profiles === undefined || profiles.length === 0
      ? effect
      : Effect.flatMap(CapabilityLimit, (caller) =>
          Effect.provideService(effect, CapabilityLimit, {
            ...caller,
            ceiling: [
              ...(caller?.ceiling ?? []),
              ...profiles.map((profile) => ({ source: "thread" as const, profile })),
            ],
          }),
        );

export const capabilityCeilingOf = (
  thread: {
    readonly capabilityProfiles?: CapabilityProfiles | undefined;
    readonly providerInstanceId: ProviderInstanceId;
  },
  settings: Pick<ServerSettings, "providerInstances">,
  policy: ManagedPolicySummary | undefined,
): CapabilityCeiling => {
  const provider = settings.providerInstances[thread.providerInstanceId]?.capabilityProfile;
  const organization = policy?.limits?.capabilityProfile;
  return [
    ...(organization === undefined
      ? []
      : [{ source: "organization" as const, profile: organization }]),
    ...(provider === undefined ? [] : [{ source: "provider" as const, profile: provider }]),
    ...(thread.capabilityProfiles ?? []).map((profile) => ({ source: "thread" as const, profile })),
  ];
};

/** Holds a caller whose own profile could not be read: refusing beats guessing there was none. */
export const UNREADABLE_CEILING: CapabilityCeiling = [
  { source: "unreadable", profile: UNREADABLE_CAPABILITY_PROFILE },
];

export const inheritedProfiles = (caller: ProfiledCaller) =>
  caller.ceiling.flatMap(({ source, profile }) => (source === "organization" ? [] : [profile]));

export const targetCapabilityRefusal = (
  caller: ProfiledCaller,
  threadId: ThreadId,
  target: CapabilityCeiling,
): string | undefined =>
  capabilityCeilingWithin(target, caller.ceiling)
    ? undefined
    : `Thread ${threadId} can use T3 tools that this call's T3 tool profile does not allow, so the call cannot act on it. Work in this thread, start a thread of your own, or tell the user what you needed.`;

/** Why a caller kept to its workspace may not act on a thread: it works in another folder, and neither the caller nor a thread of its own started it. */
export const targetOutsideWorkspace = Effect.fnUntraced(function* <E, R>(
  { ceiling, workspace }: ProfiledCaller,
  target: OrchestrationV2AppThread,
  findThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E, R>,
) {
  if (workspace === undefined || pathLimit(ceiling) === undefined) return undefined;
  if (target.id === workspace.threadId) return undefined;
  if (target.projectId === workspace.projectId) {
    if (target.worktreePath === workspace.worktreePath) return undefined;
    const seen = new Set<ThreadId>();
    let started: OrchestrationV2AppThread | null = target;
    while (started !== null && !seen.has(started.id)) {
      seen.add(started.id);
      const starter: ThreadId | undefined =
        started.lineage.parentThreadId ?? started.launchedFrom?.threadId;
      if (starter === workspace.threadId) return undefined;
      started = starter === undefined ? null : yield* findThread(starter);
    }
  }
  return `This thread's T3 tool profile keeps it to its own workspace, and thread ${target.id} works in another folder. Work in this thread, start a thread of your own, or tell the user what you needed.`;
});

/** For a thread as it is now, so call it under that thread's lock. The tool's answer gets the reason too. */
export const refusalUnderCapabilityLimit = Effect.fnUntraced(function* <E, R>(
  target: OrchestrationV2AppThread,
  settings: Pick<
    ServerSettingsService.ServerSettingsService["Service"],
    "getSettings" | "managedPolicy"
  >,
  findThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E, R>,
) {
  const caller = yield* CapabilityLimit;
  if (caller === undefined) return undefined;
  const ceiling = capabilityCeilingOf(
    target,
    yield* settings.getSettings.pipe(Effect.orDie),
    settings.managedPolicy,
  );
  const refusal =
    targetCapabilityRefusal(caller, target.id, ceiling) ??
    (yield* targetOutsideWorkspace(caller, target, findThread));
  if (refusal !== undefined && caller.refused !== undefined) {
    yield* Ref.set(caller.refused, refusal);
  }
  return refusal;
});

export const ELSEWHERE =
  "This thread's T3 tool profile keeps it to its own workspace, so the threads it starts work there or, when they get a first message, in a new worktree of the same project. Pass one of those, or tell the user what you needed.";

/** Judges the planned events, not the command, so every command that creates a thread is covered. */
export const underCapabilityLimit = (
  caller: ProfiledCaller,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
):
  | { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> }
  | { readonly refusal: string } => {
  const inherited = inheritedProfiles(caller);
  const staysInWorkspace = pathLimit(caller.ceiling) !== undefined;
  const stamped: Array<OrchestrationV2DomainEvent> = [];
  for (const event of events) {
    if (event.type !== "thread.created") {
      stamped.push(event);
      continue;
    }
    const thread: OrchestrationV2AppThread = event.payload;
    if (staysInWorkspace && caller.workspace !== undefined) {
      const { projectId, worktreePath } = caller.workspace;
      const newWorktree = events.some(
        (other) =>
          other.type === "run.created" &&
          other.threadId === event.threadId &&
          other.payload.workspacePreparation?.type === "worktree",
      );
      if (
        thread.projectId !== projectId ||
        (thread.worktreePath !== worktreePath && !(thread.worktreePath === null && newWorktree))
      ) {
        return { refusal: ELSEWHERE };
      }
    }
    const profiles = mergeCapabilityProfiles(thread.capabilityProfiles ?? [], inherited);
    if (profiles.length > CAPABILITY_PROFILES_MAX) {
      return {
        refusal: `A thread can be under at most ${CAPABILITY_PROFILES_MAX} T3 tool profiles, and this one would be under ${profiles.length}. Leave out capabilityProfile: a thread you start already has every limit you have.`,
      };
    }
    stamped.push({ ...event, payload: { ...thread, capabilityProfiles: [...profiles] } });
  }
  return { events: stamped };
};
