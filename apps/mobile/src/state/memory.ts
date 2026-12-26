import { useAtomValue } from "@effect/atom-react";
import {
  createMemoryEnvironmentAtoms,
  createMemoryStatusAtoms,
  isThreadShellEligibleForMemory,
} from "@t3tools/client-runtime/state/memory";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";
import { environmentThreadDetails } from "./threads";

export const memoryEnvironment = createMemoryEnvironmentAtoms(connectionAtomRuntime);

const memoryStatus = createMemoryStatusAtoms({
  memory: memoryEnvironment,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  connectedEnvironmentIdsAtom,
});

export const useMemoryEnvironmentIds = () => useAtomValue(memoryStatus.environmentIdsAtom);
export const useNewMemoryCount = () => useAtomValue(memoryStatus.newCountAtom);

const NOT_PAUSABLE_ATOM = Atom.make<boolean | null>(null);
const NO_THREAD_DETAIL = Atom.make<EnvironmentThreadStructure | null>(null);
const selectHasGuestShare = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.thread.guestShare != null;

export function useThreadMemoryPaused(
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "lineage" | "delegatedFrom"
  > | null,
): boolean | null {
  const eligible = isThreadShellEligibleForMemory(thread);
  const hasGuestShare = useAtomValue(
    !eligible || thread === null
      ? NO_THREAD_DETAIL
      : environmentThreadDetails.quietThreadAtom({
          environmentId: thread.environmentId,
          threadId: thread.id,
        }),
    selectHasGuestShare,
  );
  return useAtomValue(
    !eligible || thread === null || hasGuestShare
      ? NOT_PAUSABLE_ATOM
      : memoryStatus.threadPausedAtom({
          environmentId: thread.environmentId,
          threadId: thread.id,
          projectId: thread.projectId,
        }),
  );
}
