import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  MemoryListRpcInput,
  MemoryRecord,
  MemoryScope,
  MemorySearchHit,
} from "@t3tools/contracts/memory";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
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

/** The agents that keep a memory of their own and follow `nativeMode`. */
const NATIVE_MEMORY_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("githubCopilot"),
]);

export const hasNativeMemoryMode = (driver: ProviderDriverKind): boolean =>
  NATIVE_MEMORY_DRIVERS.has(driver);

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
export function searchLoadedMemories(
  memories: ReadonlyArray<MemoryRecord>,
  hits: ReadonlyArray<MemorySearchHit>,
  text: string,
): ReadonlyArray<MemoryRecord> {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const found = hits.flatMap(({ card }) => byId.get(card.id) ?? []);
  return [...new Set([...found, ...filterMemories(memories, { text })])];
}

export interface MemoryScopeGroup {
  readonly key: string;
  readonly scope: MemoryScope;
  readonly memories: ReadonlyArray<MemoryRecord>;
}

const scopeSortKey = (scope: MemoryScope) =>
  scope.type === "global"
    ? (["", ""] as const)
    : ([scope.scopeKey, scope.type === "path" ? scope.pathPrefix : ""] as const);

/** Global memories, then each project's followed by its folders'. Keeps the order in each group. */
export function groupMemoriesByScope(
  memories: ReadonlyArray<MemoryRecord>,
): ReadonlyArray<MemoryScopeGroup> {
  const groups = new Map<string, { scope: MemoryScope; memories: Array<MemoryRecord> }>();
  for (const memory of memories) {
    const key = JSON.stringify(scopeSortKey(memory.scope));
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { scope: memory.scope, memories: [memory] });
    else group.memories.push(memory);
  }
  return Array.from(groups, ([key, group]): MemoryScopeGroup => ({ key, ...group })).sort(
    (a, b) => {
      const [aProject, aFolder] = scopeSortKey(a.scope);
      const [bProject, bFolder] = scopeSortKey(b.scope);
      return aProject.localeCompare(bProject) || aFolder.localeCompare(bFolder);
    },
  );
}
