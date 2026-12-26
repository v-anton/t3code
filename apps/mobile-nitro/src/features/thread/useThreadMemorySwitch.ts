import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { reportFailure } from "../../lib/failures.ts";
import { memoryEnvironment, useThreadMemoryPaused } from "../../state/memory.ts";
import { appAtomRegistry } from "../../state/registry.ts";

/** Pauses or resumes memory for a thread; null where the user has nothing to switch. */
export function useThreadMemorySwitch(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId"> | null,
) {
  const m = useMessages();
  const paused = useThreadMemoryPaused(thread);
  const canOperate = useAtomValue(
    memoryEnvironment.setThreadMemoryOptOut.permissionAtom(thread?.environmentId ?? null),
  );
  if (thread === null || paused === null || !canOperate) return null;
  return {
    id: paused ? "resume-memory" : "pause-memory",
    title: paused
      ? m(msg("Resume memory for this thread"))
      : m(msg("Pause memory for this thread")),
    run: async () =>
      reportFailure(
        paused ? m(msg("Could not resume memory")) : m(msg("Could not pause memory")),
        await runAtomCommand(
          appAtomRegistry,
          memoryEnvironment.setThreadMemoryOptOut,
          {
            environmentId: thread.environmentId,
            input: { threadId: thread.id, disabled: !paused },
          },
          { reportFailure: false },
        ),
      ),
  };
}
