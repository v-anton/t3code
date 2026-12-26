import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/shell";
import {
  createMemoryEnvironmentAtoms,
  createMemoryStatusAtoms,
  isThreadShellEligibleForMemory,
} from "@t3tools/client-runtime/state/memory";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { useQuietThreadShellSelector } from "./entities";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentThreadDetails } from "./threads";

export const memoryEnvironment = createMemoryEnvironmentAtoms(connectionAtomRuntime);

const memoryStatus = createMemoryStatusAtoms({
  memory: memoryEnvironment,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
});

export const useMemoryEnvironmentIds = () => useAtomValue(memoryStatus.environmentIdsAtom);
export const useNewMemoryCount = () => useAtomValue(memoryStatus.newCountAtom);

export const memoryPageEnvironmentId = (
  memoryEnvironmentIds: ReadonlyArray<EnvironmentId>,
  wanted: EnvironmentId | null,
): EnvironmentId | undefined =>
  memoryEnvironmentIds.find((id) => id === wanted) ?? memoryEnvironmentIds[0];

const NOT_PAUSABLE_ATOM = Atom.make<boolean | null>(null);
const NO_THREAD_DETAIL = Atom.make<EnvironmentThreadStructure | null>(null);
const selectEligibleProjectId = (shell: EnvironmentThreadShell | null) =>
  isThreadShellEligibleForMemory(shell) ? shell!.projectId : null;
const selectHasGuestShare = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.thread.guestShare != null;

export function useThreadMemoryPaused(ref: ScopedThreadRef | null): boolean | null {
  const projectId = useQuietThreadShellSelector(ref, selectEligibleProjectId);
  const hasGuestShare = useAtomValue(
    ref === null ? NO_THREAD_DETAIL : environmentThreadDetails.quietThreadAtom(ref),
    selectHasGuestShare,
  );
  return useAtomValue(
    ref === null || projectId === null || hasGuestShare
      ? NOT_PAUSABLE_ATOM
      : memoryStatus.threadPausedAtom({ ...ref, projectId }),
  );
}
