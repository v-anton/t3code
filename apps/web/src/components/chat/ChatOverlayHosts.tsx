import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { findRewindForkCheckpoint } from "@t3tools/client-runtime/state/thread-fork";
import { rewindFileRestore } from "@t3tools/client-runtime/state/thread-repositories";
import { useAtomValue } from "@effect/atom-react";
import { T, Var } from "gt-react";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore } from "~/rightPanelStore";
import { DeviceSetup } from "../device/DeviceSetup";
import { PullRequestThreadDialog } from "../PullRequestThreadDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { WizardPopup } from "../ui/wizard";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { useDeviceState } from "../../state/device";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { registerChatOverlay } from "./threadOverlayRetention";

/**
 * Open state for overlays the chat view hosts. It lives in atoms rather than
 * ChatView state so opening or closing one renders only its host, not the
 * whole chat chrome. Each entry carries the thread it was opened for; a host
 * shows only its own thread's entry, and leaving that thread's route drops it.
 */
type ThreadOverlayAtom<T> = Atom.Writable<{ readonly threadKey: string; readonly value: T } | null>;

export function makeThreadOverlayAtom<T>(label: string): ThreadOverlayAtom<T> {
  const atom = Atom.make<{ readonly threadKey: string; readonly value: T } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`chat:${label}`),
  );
  registerChatOverlay((shown) => {
    const entry = appAtomRegistry.get(atom);
    if (entry !== null && !shown(entry.threadKey)) closeThreadOverlay(atom);
  });
  return atom;
}

export function closeThreadOverlay<T>(atom: ThreadOverlayAtom<T>): void {
  appAtomRegistry.set(atom, null);
}

export function useThreadOverlay<T>(
  atom: ThreadOverlayAtom<T>,
  threadKey: string | null,
): T | null {
  const entry = useAtomValue(atom);
  return threadKey !== null && entry?.threadKey === threadKey ? entry.value : null;
}

const pullRequestThreadDialogAtom = makeThreadOverlayAtom<{
  readonly initialReference: string | null;
  readonly key: number;
}>("pull-request-thread-dialog");

export function openPullRequestThreadDialog(threadKey: string, reference?: string): void {
  appAtomRegistry.set(pullRequestThreadDialogAtom, {
    threadKey,
    value: { initialReference: reference ?? null, key: Date.now() },
  });
}

export function PullRequestThreadDialogHost(props: {
  readonly threadKey: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd: string | null;
  readonly onPrepared: (input: {
    branch: string;
    worktreePath: string | null;
    pullRequestUrl: string;
  }) => Promise<void> | void;
}) {
  const state = useThreadOverlay(pullRequestThreadDialogAtom, props.threadKey);
  if (state === null) return null;
  // A checkout can finish after its dialog was replaced or its route left; ignore it then.
  const isCurrent = () => appAtomRegistry.get(pullRequestThreadDialogAtom)?.value === state;
  return (
    <PullRequestThreadDialog
      key={state.key}
      open
      environmentId={props.environmentId}
      threadId={props.threadId}
      cwd={props.cwd}
      initialReference={state.initialReference}
      onOpenChange={(open) => {
        if (!open && isCurrent()) closeThreadOverlay(pullRequestThreadDialogAtom);
      }}
      onPrepared={(input) => (isCurrent() ? props.onPrepared(input) : undefined)}
    />
  );
}

const deviceSetupDialogAtom = makeThreadOverlayAtom<true>("device-setup-dialog");

export function openDeviceSetupDialog(threadKey: string): void {
  appAtomRegistry.set(deviceSetupDialogAtom, { threadKey, value: true });
}

function DeviceSetupDialogContent(props: { readonly threadRef: ScopedThreadRef }) {
  const { state } = useDeviceState(props.threadRef.environmentId);
  return (
    <DeviceSetup
      environmentId={props.threadRef.environmentId}
      state={state}
      onComplete={() => {
        useRightPanelStore.getState().open(props.threadRef, "device");
        closeThreadOverlay(deviceSetupDialogAtom);
      }}
    />
  );
}

export function DeviceSetupDialogHost(props: {
  readonly threadKey: string | null;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const open = useThreadOverlay(deviceSetupDialogAtom, props.threadKey) !== null;
  const { threadRef } = props;
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeThreadOverlay(deviceSetupDialogAtom);
      }}
    >
      <WizardPopup>
        {open && threadRef ? <DeviceSetupDialogContent threadRef={threadRef} /> : null}
      </WizardPopup>
    </Dialog>
  );
}

const branchRestoreConfirmAtom = makeThreadOverlayAtom<true>("branch-restore-confirm");

export function openBranchRestoreConfirm(threadKey: string): void {
  appAtomRegistry.set(branchRestoreConfirmAtom, { threadKey, value: true });
}

export function BranchRestoreConfirmHost(props: {
  readonly threadKey: string | null;
  readonly threadBranch: string;
  readonly canWriteSourceControl: boolean;
  readonly onConfirm: () => void;
}) {
  const open = useThreadOverlay(branchRestoreConfirmAtom, props.threadKey) !== null;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeThreadOverlay(branchRestoreConfirmAtom);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Switch to{" "}
              <code className="font-medium">
                <Var>{props.threadBranch}</Var>
              </code>
              ?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              You have uncommitted changes. They'll carry over to the other branch, or block the
              switch if they conflict.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="default"
            disabled={!props.canWriteSourceControl}
            onClick={() => {
              closeThreadOverlay(branchRestoreConfirmAtom);
              props.onConfirm();
            }}
          >
            <T>Switch branch</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

interface PendingRevert {
  readonly turnCount: number;
  readonly messageId: MessageId;
  /** The server kept the files, because another thread works in the same checkout. */
  readonly filesRefused?: true;
}

const revertConfirmAtom = makeThreadOverlayAtom<PendingRevert>("revert-confirm");

export function openRevertConfirm(threadKey: string, pending: PendingRevert): void {
  appAtomRegistry.set(revertConfirmAtom, { threadKey, value: pending });
}

export function RevertConfirmHost(props: {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  /** The thread's worktree, which may be a task folder. */
  readonly taskFolderPath: string | null;
  readonly projection: Pick<ThreadStructure, "thread" | "checkpoints" | "checkpointScopes"> | null;
  readonly worktreePath: string | null;
  /** False when the provider cannot go back in its conversation, so only a fork can. */
  readonly canRevert: boolean;
  readonly canForkIntoWorktree: boolean;
  readonly onConfirm: (turnCount: number, messageId: MessageId, restoreFiles: boolean) => void;
  readonly onFork: (turnCount: number, messageId: MessageId) => void;
}) {
  const open = useThreadOverlay(revertConfirmAtom, props.threadKey);
  // The closing dialog keeps its text and buttons.
  const [pending, setPending] = useState(open);
  if (open !== null && open !== pending) setPending(open);
  const checkpoint =
    pending === null ? undefined : findRevertCheckpoint(props.projection, pending.turnCount);
  const canFork =
    pending !== null &&
    props.canForkIntoWorktree &&
    findRewindForkCheckpoint(props.projection, pending.turnCount) !== undefined;
  // Only a missing snapshot depends on the task folder: its repositories may still restore.
  const taskFolderQuery = useEnvironmentQuery(
    checkpoint?.status === "missing" && props.taskFolderPath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.taskFolderPath },
        })
      : null,
  );
  const fileRestore =
    // The server refuses file restore outside an isolated worktree.
    props.projection === null || props.worktreePath === null
      ? null
      : rewindFileRestore({
          projection: props.projection,
          checkpoint,
          taskFolder: taskFolderQuery.data?.taskFolder,
        });
  const confirm = (restoreFiles: boolean) => {
    if (open === null || (restoreFiles && fileRestore === null)) return;
    closeThreadOverlay(revertConfirmAtom);
    props.onConfirm(open.turnCount, open.messageId, restoreFiles);
  };
  const fork = () => {
    if (open === null) return;
    closeThreadOverlay(revertConfirmAtom);
    props.onFork(open.turnCount, open.messageId);
  };
  const filesRefused = pending?.filesRefused === true;
  // The usual rewind is blocked here, so the fork is the way back.
  const forkFirst = canFork && (!props.canRevert || filesRefused);
  return (
    <AlertDialog
      open={open !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeThreadOverlay(revertConfirmAtom);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Edit from here?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {!props.canRevert ? (
              <T>
                This provider cannot rewind its conversation. A fork starts before this message, in
                its own worktree with the files as they were. Your prompt and attachments go to its
                composer, and this thread stays as it is.
              </T>
            ) : filesRefused ? (
              <T>
                Another thread works in this checkout, so its files stay as they are. A fork starts
                before this message, in its own worktree with the files as they were. Your prompt
                and attachments go to its composer, and this thread stays as it is.
              </T>
            ) : canFork && props.worktreePath === null ? (
              <T>
                Rewind chat to before this message. Your prompt and attachments return to the
                composer. Files in the project folder stay as they are. To go back to the files as
                they were, fork into a new worktree.
              </T>
            ) : fileRestore === "repositories" ? (
              <T>
                Rewind chat to before this message. Your prompt and attachments return to the
                composer. “Revert repositories too” also undoes your own edits in this thread’s
                repository worktrees. Files in the project folder itself stay as they are.
              </T>
            ) : (
              <T>
                Rewind chat to before this message. Your prompt and attachments return to the
                composer. “Revert files too” also undoes your own edits.
              </T>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {/* The server restores files only in a worktree, so the project folder offers the fork. */}
          {forkFirst ? null : canFork && props.worktreePath === null ? (
            <Button variant="outline" onClick={fork}>
              <T>Fork into a new worktree</T>
            </Button>
          ) : (
            <Button
              variant="destructive-outline"
              disabled={fileRestore === null}
              onClick={() => confirm(true)}
            >
              {fileRestore === "repositories" ? (
                <T>Revert repositories too</T>
              ) : (
                <T>Revert files too</T>
              )}
            </Button>
          )}
          {props.canRevert ? (
            <Button variant={forkFirst ? "outline" : "default"} onClick={() => confirm(false)}>
              <T>Revert and keep changes</T>
            </Button>
          ) : null}
          {forkFirst ? (
            <Button onClick={fork}>
              <T>Fork into a new worktree</T>
            </Button>
          ) : null}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
