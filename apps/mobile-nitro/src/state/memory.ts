import { useAtomValue } from "@effect/atom-react";
import {
  createMemoryEnvironmentAtoms,
  createMemoryStatusAtoms,
} from "@t3tools/client-runtime/state/memory";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";

export const memoryEnvironment = createMemoryEnvironmentAtoms(connectionAtomRuntime);

const memoryStatus = createMemoryStatusAtoms({
  memory: memoryEnvironment,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  connectedEnvironmentIdsAtom,
});

export const useMemoryEnvironmentIds = () => useAtomValue(memoryStatus.environmentIdsAtom);
export const useNewMemoryCount = () => useAtomValue(memoryStatus.newCountAtom);

/** Null where there is nothing to pause: see `threadPausedAtom`. */
export const useThreadMemoryPaused = (
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId"> | null,
): boolean | null =>
  useOptionalAtomValue(
    thread === null
      ? null
      : memoryStatus.threadPausedAtom({
          environmentId: thread.environmentId,
          threadId: thread.id,
          projectId: thread.projectId,
        }),
  );
