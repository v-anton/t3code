import type { EnvironmentId, MemoryId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MemoryListRpcInput, MemoryRecord, MemorySearchHit } from "@t3tools/contracts/memory";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

// Every open list and search filters differently, so a change bumps this instead of naming them.
const memoryRevisions = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive),
);
const threadOptOutRevisions = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

interface EnvironmentTarget {
  readonly environmentId: EnvironmentId;
}

const bump =
  (revisions: typeof memoryRevisions) =>
  ({ environmentId }: EnvironmentTarget, registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => registry.update(revisions(environmentId), (revision) => revision + 1));

/** Reads and commands for an environment's memories. A command refreshes the reads it can change. */
export function createMemoryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const refreshTrigger = ({ environmentId }: EnvironmentTarget) => memoryRevisions(environmentId);
  // In order per environment, so a quick pin and unpin ends the way the user left it.
  const mutation = {
    scheduler: createAtomCommandScheduler(),
    concurrency: {
      mode: "serial" as const,
      key: ({ environmentId }: EnvironmentTarget) => environmentId,
    },
    // On failure too: a lost reply can hide a change the server made.
    onSettled: bump(memoryRevisions),
  };
  return {
    listMemories: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:memory:list",
      tag: WS_METHODS.memoryList,
      refreshTrigger,
    }),
    searchMemories: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:memory:search",
      tag: WS_METHODS.memorySearch,
      refreshTrigger,
    }),
    getMemory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:memory:get",
      tag: WS_METHODS.memoryGet,
      refreshTrigger,
    }),
    getThreadMemoryOptOut: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:memory:thread-opt-out",
      tag: WS_METHODS.memoryGetThreadOptOut,
      refreshTrigger: ({ environmentId }) => threadOptOutRevisions(environmentId),
    }),
    saveMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:save",
      tag: WS_METHODS.memorySave,
      ...mutation,
    }),
    updateMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:update",
      tag: WS_METHODS.memoryUpdate,
      ...mutation,
    }),
    retractMemory: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:retract",
      tag: WS_METHODS.memoryRetract,
      ...mutation,
    }),
    markMemoriesReviewed: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:mark-reviewed",
      tag: WS_METHODS.memoryMarkReviewed,
      ...mutation,
    }),
    importNativeMemories: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:import-native",
      tag: WS_METHODS.memoryImportNative,
      ...mutation,
    }),
    exportMemoryMarkdown: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:export-markdown",
      tag: WS_METHODS.memoryExportMarkdown,
    }),
    setThreadMemoryOptOut: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:memory:set-thread-opt-out",
      tag: WS_METHODS.memorySetThreadOptOut,
      scheduler: mutation.scheduler,
      concurrency: mutation.concurrency,
      onSettled: bump(threadOptOutRevisions),
    }),
  };
}

type MemoryConfig = { readonly settings: ServerSettings } | null | undefined;

/** Whether memory is on for a project, which can differ from its environment. */
export const isMemoryEnabledForProject = (
  config: MemoryConfig,
  projectId: ProjectId | null,
): boolean =>
  config != null && resolveProjectSettings(config.settings, projectId).settings.memory.enabled;

export const isMemoryEnabledForEnvironment = (config: MemoryConfig): boolean =>
  isMemoryEnabledForProject(config, null);

/** Whether an environment uses memory at all, even if only one of its projects turned it on. */
export const isMemoryUsedOnEnvironment = (config: MemoryConfig): boolean =>
  isMemoryEnabledForEnvironment(config) ||
  Object.values(config?.settings.projectSettingsOverrides ?? {}).some(
    (overrides) => overrides.memoryEnabled === true,
  );

/**
 * What an app shows of memory outside the manager: which connected environments use it, how many
 * memories are new, and whether a thread is paused.
 */
export function createMemoryStatusAtoms(input: {
  readonly memory: Pick<
    ReturnType<typeof createMemoryEnvironmentAtoms>,
    "listMemories" | "getThreadMemoryOptOut"
  >;
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, NonNullable<MemoryConfig>>>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
}) {
  // A key rather than a list, so a settings push that leaves memory alone renders nothing again.
  const environmentsKeyAtom = Atom.make((get) => {
    const configs = get(input.serverConfigsAtom);
    return get(input.connectedEnvironmentIdsAtom)
      .filter((id) => isMemoryUsedOnEnvironment(configs.get(id)))
      .join("\n");
  }).pipe(Atom.withLabel("memory-status:environments"));
  const environmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const key = get(environmentsKeyAtom);
    return key === "" ? [] : (key.split("\n") as EnvironmentId[]);
  }).pipe(Atom.withLabel("memory-status:environment-ids"));
  const newCountAtom = Atom.make((get) =>
    get(environmentIdsAtom).reduce((count, environmentId) => {
      const list = get(
        input.memory.listMemories({
          environmentId,
          input: { status: "active", unreviewedOnly: true, limit: 1 },
        }),
      );
      return count + (list._tag === "Success" ? list.value.unreviewedCount : 0);
    }, 0),
  ).pipe(Atom.withLabel("memory-status:new-count"));
  const threadPausedFamily = Atom.family((key: string) => {
    const [environmentId, threadId, projectId] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      ProjectId | null,
    ];
    return Atom.make((get): boolean | null => {
      if (!isMemoryEnabledForProject(get(input.serverConfigsAtom).get(environmentId), projectId)) {
        return null;
      }
      const optOut = get(
        input.memory.getThreadMemoryOptOut({ environmentId, input: { threadId } }),
      );
      return AsyncResult.getOrElse(optOut, () => null)?.disabled ?? null;
    }).pipe(Atom.withLabel("memory-status:thread-paused"));
  });
  return {
    /** The connected environments that use memory, for all of their projects or for some. */
    environmentIdsAtom,
    /** How many memories nobody has reviewed yet, on every environment that uses memory. */
    newCountAtom,
    /**
     * Whether the user turned memory off for a thread. Null while memory is off for its project,
     * where there is nothing to pause, and until the environment has answered.
     */
    threadPausedAtom: (thread: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId | null;
    }) =>
      threadPausedFamily(JSON.stringify([thread.environmentId, thread.threadId, thread.projectId])),
  };
}

/** The agents that keep a memory of their own and follow `nativeMode`. */
const NATIVE_MEMORY_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("githubCopilot"),
]);

export const hasNativeMemoryMode = (driver: ProviderDriverKind): boolean =>
  NATIVE_MEMORY_DRIVERS.has(driver);

/** An environment's enabled agents that follow `nativeMode`, by the name the user gave them. */
export const nativeMemoryAgents = (providers: ReadonlyArray<ServerProvider>) =>
  providers
    .filter((provider) => provider.enabled && hasNativeMemoryMode(provider.driver))
    .map((provider) => ({
      instanceId: provider.instanceId,
      name: resolveProviderInstanceDisplayName(provider),
    }));

/**
 * What a manager over several environments lists. Checkouts of a repository on one environment
 * share its memories, so each environment comes once. Environments that don't use memory show only
 * when none of the others do, so the user can still reach what they hold.
 */
export function memoryManagerTargets<
  Environment extends {
    readonly environmentId: EnvironmentId;
    readonly serverConfig: MemoryConfig;
  },
>(
  environments: ReadonlyArray<Environment>,
  checkouts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
  }> | null,
) {
  const targets = environments.flatMap((environment) => {
    const checkout = checkouts?.find(
      ({ environmentId }) => environmentId === environment.environmentId,
    );
    return checkouts !== null && checkout === undefined
      ? []
      : [{ environment, projectId: checkout?.id ?? null }];
  });
  const inUse = targets.filter(({ environment }) =>
    isMemoryUsedOnEnvironment(environment.serverConfig),
  );
  return inUse.length > 0 ? inUse : targets;
}

/** Matches the server's `unreviewedCount`: a memory that is gone needs no review. */
const isUnreviewed = (memory: MemoryRecord) =>
  memory.status === "active" && memory.reviewedAt === null;

export const countUnreviewedMemories = (memories: ReadonlyArray<MemoryRecord>): number =>
  memories.filter(isUnreviewed).length;

export interface MemoryFilter extends Pick<
  MemoryListRpcInput,
  "scopeType" | "kind" | "status" | "pinnedOnly" | "unreviewedOnly"
> {
  /** Every word must appear somewhere in the memory. */
  readonly text?: string;
}

export function filterMemories(
  memories: ReadonlyArray<MemoryRecord>,
  filter: MemoryFilter,
): ReadonlyArray<MemoryRecord> {
  const words = (filter.text ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
  return memories.filter((memory) => {
    if (filter.scopeType !== undefined && memory.scope.type !== filter.scopeType) return false;
    if (filter.kind !== undefined && memory.kind !== filter.kind) return false;
    if (filter.status !== undefined && memory.status !== filter.status) return false;
    if (filter.pinnedOnly === true && !memory.pinned) return false;
    if (filter.unreviewedOnly === true && !isUnreviewed(memory)) return false;
    if (words.length === 0) return true;
    const text = [memory.title, memory.summary, memory.body, ...memory.symbols, ...memory.cues]
      .join("\n")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Pinned first, then the most recently changed. */
export const sortMemoriesForManager = (
  memories: ReadonlyArray<MemoryRecord>,
): ReadonlyArray<MemoryRecord> =>
  [...memories].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
      a.id.localeCompare(b.id),
  );

/**
 * What a search shows of a loaded list: the server's matches in its order, then the rest that hold
 * every word. The server returns only its best few, and nothing yet while it is still searching.
 */
function searchLoadedMemories(
  memories: ReadonlyArray<MemoryRecord>,
  hits: ReadonlyArray<MemorySearchHit>,
  text: string,
): ReadonlyArray<MemoryRecord> {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const found = hits.flatMap(({ card }) => byId.get(card.id) ?? []);
  return [...new Set([...found, ...filterMemories(memories, { text })])];
}

/** The most memories the server lists or marks at once. */
export const MEMORY_LIST_LIMIT = 500;
export const MEMORY_SEARCH_LIMIT = 20;
const MEMORY_SEARCH_MAX_CHARS = 400;

/** What was typed as a search the server accepts. */
export const memorySearchText = (typed: string) =>
  typed.trim().slice(0, MEMORY_SEARCH_MAX_CHARS).trim();

/**
 * The rows of a manager, and the search matches past the end of a list the server cut short. Those
 * have no record yet, so a client loads each by its id.
 */
export function memoryManagerRows(
  memories: ReadonlyArray<MemoryRecord>,
  hits: ReadonlyArray<MemorySearchHit>,
  text: string,
): {
  readonly matches: ReadonlyArray<MemoryRecord>;
  readonly unlistedIds: ReadonlyArray<MemoryId>;
  readonly truncated: boolean;
} {
  const sorted = sortMemoriesForManager(memories);
  const truncated = memories.length >= MEMORY_LIST_LIMIT;
  const listedIds = new Set(memories.map(({ id }) => id));
  return {
    matches: text === "" ? sorted : searchLoadedMemories(sorted, hits, text),
    unlistedIds: truncated
      ? hits.flatMap(({ card }) => (listedIds.has(card.id) ? [] : card.id))
      : [],
    truncated,
  };
}
