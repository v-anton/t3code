import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createMemoryEnvironmentAtoms,
  createMemoryStatusAtoms,
} from "@t3tools/client-runtime/state/memory";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { useQuietThreadShellSelector } from "./entities";
import { environmentPresentations, environmentSummaries } from "./presentation";

export const memoryEnvironment = createMemoryEnvironmentAtoms(connectionAtomRuntime);

const memoryStatus = createMemoryStatusAtoms({
  memory: memoryEnvironment,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
});

export const useMemoryEnvironmentIds = () => useAtomValue(memoryStatus.environmentIdsAtom);
export const useNewMemoryCount = () => useAtomValue(memoryStatus.newCountAtom);

/** The environment to open the memory page on: the wanted one if it uses memory, or else any. */
export const memoryPageEnvironmentId = (
  memoryEnvironmentIds: ReadonlyArray<EnvironmentId>,
  wanted: EnvironmentId | null,
): EnvironmentId | undefined =>
  memoryEnvironmentIds.find((id) => id === wanted) ?? memoryEnvironmentIds[0];

const NOT_PAUSABLE_ATOM = Atom.make<boolean | null>(null);
const selectProjectId = (shell: EnvironmentThreadShell | null) => shell?.projectId ?? null;

/** Null where there is nothing to pause: see `threadPausedAtom`. */
export function useThreadMemoryPaused(ref: ScopedThreadRef | null): boolean | null {
  const projectId = useQuietThreadShellSelector(ref, selectProjectId);
  return useAtomValue(
    ref === null ? NOT_PAUSABLE_ATOM : memoryStatus.threadPausedAtom({ ...ref, projectId }),
  );
}
