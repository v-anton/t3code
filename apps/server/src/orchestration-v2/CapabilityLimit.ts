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
  limitsPaths,
  mergeCapabilityProfiles,
  type CapabilityCeiling,
} from "@t3tools/shared/capabilityProfile";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

/** An agent whose T3 tools a profile limits, for as long as one of its calls runs. */
export interface ProfiledCaller {
  readonly ceiling: CapabilityCeiling;
  /** Where the calling thread works; absent for a call from a linked environment. */
  readonly workspace?:
    | { readonly projectId: ProjectId; readonly worktreePath: string | null }
    | undefined;
}

export interface CapabilityLimitValue extends ProfiledCaller {
  /** Set to what a refusal says, since handlers replace the errors of the commands they send. */
  readonly refused?: Ref.Ref<string | undefined>;
}

/**
 * The profile of the agent whose call this fiber runs. The orchestrator reads it under the thread
 * lock, so no tool can start or drive a thread that may do more, whichever tool it is.
 */
export const CapabilityLimit = Context.Reference<CapabilityLimitValue | undefined>(
  "t3/orchestration-v2/CapabilityLimit",
  { defaultValue: () => undefined },
);

/**
 * Runs `effect` within `profiles` too, as when an agent asks for them on a thread it starts: a
 * retried key can land on one whose user has lifted them since.
 */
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

/** Every profile a thread is under right now. */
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

/** What the threads this caller starts are stamped with. The organization's profile is on them anyway. */
export const inheritedProfiles = (caller: ProfiledCaller) =>
  caller.ceiling.flatMap(({ source, profile }) => (source === "organization" ? [] : [profile]));

/** Why a caller may not act on a thread, or undefined when its profile covers the thread's. */
export const targetCapabilityRefusal = (
  caller: ProfiledCaller,
  threadId: ThreadId,
  target: CapabilityCeiling,
): string | undefined =>
  capabilityCeilingWithin(target, caller.ceiling)
    ? undefined
    : `Thread ${threadId} can use T3 tools that this call's T3 tool profile does not allow, so the call cannot act on it. Work in this thread, start a thread of your own, or tell the user what you needed.`;

const ELSEWHERE =
  "This thread's T3 tool profile keeps it to its own workspace, so the threads it starts work there or in a new worktree of the same project. Leave out the project and worktree, or tell the user what you needed.";

/**
 * A planned command's events with each thread they create under the caller's profile, or why the
 * caller may not create one. Judged by events, so every command that creates a thread is covered.
 */
export const underCapabilityLimit = (
  caller: ProfiledCaller,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
):
  | { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> }
  | { readonly refusal: string } => {
  const inherited = inheritedProfiles(caller);
  const staysInWorkspace = limitsPaths(caller.ceiling) !== undefined;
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
