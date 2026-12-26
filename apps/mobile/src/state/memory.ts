import { useAtomValue } from "@effect/atom-react";
import {
  createMemoryEnvironmentAtoms,
  createMemoryStatusAtoms,
} from "@t3tools/client-runtime/state/memory";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";

export const memoryEnvironment = createMemoryEnvironmentAtoms(connectionAtomRuntime);

const memoryStatus = createMemoryStatusAtoms({
  memory: memoryEnvironment,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  connectedEnvironmentIdsAtom,
});

export const useMemoryEnvironmentIds = () => useAtomValue(memoryStatus.environmentIdsAtom);
export const useNewMemoryCount = () => useAtomValue(memoryStatus.newCountAtom);

const NOT_PAUSABLE_ATOM = Atom.make<boolean | null>(null);

/** Null where there is nothing to pause: see `threadPausedAtom`. */
export function useThreadMemoryPaused(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId"> | null,
): boolean | null {
  return useAtomValue(
    thread === null
      ? NOT_PAUSABLE_ATOM
      : memoryStatus.threadPausedAtom({
          environmentId: thread.environmentId,
          threadId: thread.id,
          projectId: thread.projectId,
        }),
  );
}
