import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  FORK_WORKSPACE_COPY,
  forkRefusalMessage,
  readForkWorkspaceChoices,
} from "@t3tools/client-runtime/state/thread-fork";
import { type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadForkWorkspace } from "@t3tools/contracts/orchestrationV2";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell, watchShownPage } from "./threadForkNavigation";

const FORK_WORKSPACE_ATOMS = {
  configValueAtom: serverEnvironment.configValueAtom,
  projectAtom: environmentProjects.projectAtom,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  threadAtom: environmentThreadDetails.threadAtom,
  vcsStatusAtom: vcsEnvironment.status,
};

export function useForkFromRun(threadRef: ScopedThreadRef, sourceTitle: string) {
  const { environmentId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const forkThread = useAtomCommand(threadEnvironment.fork, "fork from response");
  const selectDetail = useSelectWorkspaceDetail();
  const [busy, setBusy] = useState(false);
  /** `onChosen` runs once the workspace is settled, and cancels the fork by returning false. */
  const fork = (
    { sourceThreadId, runId }: { sourceThreadId: ThreadId; runId: RunId },
    onChosen: () => boolean = () => true,
  ) => {
    if (busy) return;
    const stillOnSourcePage = watchShownPage();
    const start = (workspace: OrchestrationV2ThreadForkWorkspace) => {
      if (!onChosen()) return;
      const targetThreadId = ThreadId.make(uuidv4());
      setBusy(true);
      void Haptics.selectionAsync();
      void forkThread({
        environmentId,
        input: {
          sourceThreadId,
          targetThreadId,
          sourcePoint: { type: "run", runId },
          workspace,
          title: gt`${{ title: sourceTitle }} fork`,
          creationSource: "mobile",
        },
      })
        .then(async (result) => {
          if (isAtomCommandInterrupted(result)) return;
          if (result._tag !== "Success") {
            const refusal = forkRefusalMessage(squashAtomCommandFailure(result), m);
            if (refusal !== null) Dialog.alert(gt`Could not fork`, refusal);
            else {
              Dialog.alert(
                gt`Could not confirm fork`,
                gt`Reconnect and check the thread list before trying again.`,
              );
            }
            return;
          }
          const targetThreadReady = await waitForThreadShell({
            environmentId,
            threadId: targetThreadId,
          });
          if (!targetThreadReady) {
            Dialog.alert(
              gt`Fork created`,
              gt`Its thread data did not reach this client. Reconnect and try opening it from the thread list.`,
            );
            return;
          }
          if (!stillOnSourcePage()) return;
          selectDetail({
            name: "Thread",
            params: { environmentId, threadId: targetThreadId },
          });
        })
        .finally(() => setBusy(false));
    };
    const choices = readForkWorkspaceChoices(
      appAtomRegistry,
      FORK_WORKSPACE_ATOMS,
      threadRef,
      sourceThreadId,
    );
    if (choices.length === 1) return start(choices[0]);
    void Dialog.choose(
      gt`Where should the fork work?`,
      choices.map((workspace) => ({
        text: m(FORK_WORKSPACE_COPY[workspace].label),
        onPress: () => start(workspace),
      })),
      choices
        .map((workspace) => FORK_WORKSPACE_COPY[workspace])
        .map(({ label, description }) => `${m(label)}\n${m(description)}`)
        .join("\n\n"),
    );
  };
  return { fork, busy };
}
