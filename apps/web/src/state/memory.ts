import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createMemoryEnvironmentAtoms,
  isMemoryEnabledForProject,
  isMemoryUsedOnEnvironment,
} from "@t3tools/client-runtime/state/memory";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { useQuietThreadShellSelector } from "./entities";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

export const memoryEnvironment = createMemoryEnvironmentAtoms(connectionAtomRuntime);

// A key rather than a list, so a settings push that leaves memory alone renders nothing again.
const memoryEnvironmentsKeyAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return environmentIdsKey(
    get(environmentSummaries.connectedEnvironmentIdsAtom).filter((id) =>
      isMemoryUsedOnEnvironment(configs.get(id)),
    ),
  );
}).pipe(Atom.withLabel("web-memory:environments"));

const memoryEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const key = get(memoryEnvironmentsKeyAtom);
  return key === "" ? [] : (key.split("\n") as EnvironmentId[]);
}).pipe(Atom.withLabel("web-memory:environment-ids"));

/** The connected environments that use memory, for all of their projects or for some. */
export function useMemoryEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(memoryEnvironmentIdsAtom);
}

/** The environment to open the memory page on: the wanted one if it uses memory, or else any. */
export const memoryPageEnvironmentId = (
  memoryEnvironmentIds: ReadonlyArray<EnvironmentId>,
  wanted: EnvironmentId | null,
): EnvironmentId | undefined =>
  memoryEnvironmentIds.find((id) => id === wanted) ?? memoryEnvironmentIds[0];

const newMemoryListsAtom = environmentAtomList("web-memory:new", (environmentId: EnvironmentId) =>
  memoryEnvironment.listMemories({
    environmentId,
    input: { status: "active", unreviewedOnly: true, limit: 1 },
  }),
);

const newMemoryCountAtom = Atom.make((get) =>
  get(newMemoryListsAtom(get(memoryEnvironmentsKeyAtom))).reduce(
    (count, list) => count + (list._tag === "Success" ? list.value.unreviewedCount : 0),
    0,
  ),
).pipe(Atom.withLabel("web-memory:new-count"));

/** How many memories nobody has reviewed yet, on every environment that uses memory. */
export function useNewMemoryCount(): number {
  return useAtomValue(newMemoryCountAtom);
}

const NO_SETTINGS_ATOM = Atom.make<ServerSettings | null>(null);
const selectProjectId = (shell: EnvironmentThreadShell | null) => shell?.projectId ?? null;

/**
 * Whether the user turned memory off for a thread. Null while memory is off for its project, where
 * there is nothing to pause, and until the environment has answered.
 */
export function useThreadMemoryPaused(ref: ScopedThreadRef | null): boolean | null {
  const projectId = useQuietThreadShellSelector(ref, selectProjectId);
  const enabled = useAtomValue(
    ref === null ? NO_SETTINGS_ATOM : serverEnvironment.settingsValueAtom(ref.environmentId),
    (settings) => settings !== null && isMemoryEnabledForProject({ settings }, projectId),
  );
  const { data } = useEnvironmentQuery(
    ref !== null && enabled
      ? memoryEnvironment.getThreadMemoryOptOut({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        })
      : null,
  );
  return enabled ? (data?.disabled ?? null) : null;
}
