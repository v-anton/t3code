import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";

import { memoryEnvironment, useThreadMemoryPaused } from "../../state/memory";
import { useAtomCommand } from "../../state/use-atom-command";
import { reportMemoryFailure } from "../settings/reportMemoryFailure";

/** Pauses or resumes memory for a thread; null where the user has nothing to switch. */
export function useThreadMemorySwitch(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId"> | null,
) {
  const gt = useGT();
  const paused = useThreadMemoryPaused(thread);
  const canOperate = useAtomValue(
    memoryEnvironment.setThreadMemoryOptOut.permissionAtom(thread?.environmentId ?? null),
  );
  const setOptOut = useAtomCommand(memoryEnvironment.setThreadMemoryOptOut, {
    reportFailure: false,
  });
  if (thread === null || paused === null || !canOperate) return null;
  return {
    id: paused ? "resume-memory" : "pause-memory",
    title: paused ? gt`Resume memory for this thread` : gt`Pause memory for this thread`,
    run: async () =>
      reportMemoryFailure(
        await setOptOut({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, disabled: !paused },
        }),
        paused ? gt`Could not resume memory` : gt`Could not pause memory`,
      ),
  };
}
