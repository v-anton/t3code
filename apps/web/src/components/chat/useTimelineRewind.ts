import { useMessages, msg } from "gt-react";
import { translatableError } from "@t3tools/client-runtime/errors";
import {
  findRewindForkCheckpoint,
  FORK_WORKSPACE_COPY,
  forkErrorMessage,
  forkWorkspaceChoices,
  isSharedWorkspaceRestoreRefusal,
} from "@t3tools/client-runtime/state/thread-fork";

import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { Project, SessionPhase } from "../../types";
import { useStableCallback } from "../../hooks/useStableCallback";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ForkThreadInput } from "@t3tools/client-runtime/operations";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { type ChatMessage } from "../../types";
import { newThreadId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useComposerDraftStore } from "../../composerDraftStore";
import { threadEnvironment } from "../../state/threads";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { openRevertConfirm } from "./ChatOverlayHosts";
import { assetEnvironment } from "../../state/assets";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { revertThreadToTurnCount, rewindToMessage } from "./chatViewSend";
import { makeThreadErrorSetter } from "../ChatView.logic";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import type { ForkMenuOrigin } from "./timelineRowContext";

interface TimelineRewindInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly serverProjection: Pick<
    ThreadStructure,
    "thread" | "checkpoints" | "checkpointScopes"
  > | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly timelineMessages: ReadonlyArray<ChatMessage>;
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isRevertingCheckpoint: boolean;
  readonly supportsConversationRollback: boolean;
  /** What decides where a fork of a thread here can work, besides that thread itself. */
  readonly forkContext: Omit<Parameters<typeof forkWorkspaceChoices>[0], "source" | "project"> & {
    readonly project: Project | null;
  };
  readonly canForkIntoWorktree: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableLabel: string | null;
  readonly promptRef: { current: string };
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Going back in a thread's timeline: reverting to an earlier turn (restoring that message into
 * the composer), and forking a new thread from a run or from before a message.
 */
export function useTimelineRewind(input: TimelineRewindInput) {
  const m = useMessages();
  const {
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    serverProjection,
    activeThread,
    timelineMessages,
    phase,
    isSendBusy,
    isRevertingCheckpoint,
    supportsConversationRollback,
    forkContext,
    canForkIntoWorktree,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    promptRef,
    composerRef,
    composerDraftTarget,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const router = useRouter();
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });

  const revertThreadCheckpoint = useOrchestrationCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });
  const forkThread = useAtomCommand(threadEnvironment.fork, { reportFailure: false });

  // The source is the chat on screen; latestLocation also holds a pending navigation away from it.
  const readSourcePathname = () =>
    (router.state.resolvedLocation ?? router.state.location).pathname;
  const openForkFrom = async (sourcePathname: string, forkRef: ScopedThreadRef) => {
    if (router.latestLocation.pathname !== sourcePathname) return;
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(forkRef),
    });
  };
  const setRewinding = (rewinding: boolean) => {
    useComposerDraftStore.setState((store) => {
      const keys = new Set(store.rewindingThreadKeys);
      if (rewinding) keys.add(routeThreadKey);
      else keys.delete(routeThreadKey);
      return { rewindingThreadKeys: keys };
    });
  };
  /** A new worktree runs the project's own setup commands, which a person approves first. */
  const approveWorktree = async () => {
    const { project } = forkContext;
    if (!activeThread || project === null) return false;
    const approval = await ensureWorktreeLayoutApproved({
      environmentId,
      projectId: project.id,
      projectTitle: project.title,
    });
    if (approval.status === "blocked") setThreadError(activeThread.id, approval.message);
    return approval.status === "proceed";
  };
  /** Resolves once this client can open the fork. Interrupted commands fail without an error. */
  const createFork = async (
    forkRef: ScopedThreadRef,
    fork: Omit<ForkThreadInput, "targetThreadId" | "title">,
  ): Promise<{ readonly created: boolean; readonly error?: unknown }> => {
    const result = await forkThread({
      environmentId,
      input: {
        ...fork,
        targetThreadId: forkRef.threadId,
        ...(activeThread ? { title: m(msg`${{ title: activeThread.title }} fork`) } : {}),
      },
    });
    if (result._tag === "Failure") {
      return isAtomCommandInterrupted(result)
        ? { created: false }
        : { created: false, error: squashAtomCommandFailure(result) };
    }
    if (await waitForThreadShell(forkRef)) return { created: true };
    return {
      created: false,
      error: translatableError(
        msg(
          "The fork was created, but its thread data did not reach this client. Reconnect and try opening it from the sidebar.",
        ),
      ),
    };
  };

  const onRevertToTurnCount = async (
    turnCount: number,
    messageId: MessageId,
    restoreFiles?: boolean,
  ) => {
    const localApi = readLocalApi();
    if (
      !localApi ||
      !activeThread ||
      isRevertingCheckpoint ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const message = timelineMessages.find((message) => message.id === messageId);
    if (!message || message.role !== "user") return;

    const canForkHere =
      canForkIntoWorktree && findRewindForkCheckpoint(serverProjection, turnCount) !== undefined;
    if (!supportsConversationRollback && !canForkHere) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "This provider does not support reverting conversation history. Start a new thread instead.",
          ),
        ),
      );
      return;
    }
    if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
      setThreadError(
        activeThread.id,
        m(
          msg`Reconnect ${{ environment: activeEnvironmentUnavailableLabel }} before reverting checkpoints.`,
        ),
      );
      return;
    }
    if (supportsConversationRollback && (phase === "running" || isSendBusy)) {
      setThreadError(
        activeThread.id,
        m(msg("Interrupt the current turn before reverting checkpoints.")),
      );
      return;
    }
    if (restoreFiles === undefined) {
      openRevertConfirm(routeThreadKey, { turnCount, messageId });
      return;
    }

    setRewinding(true);
    setThreadError(activeThread.id, null);
    const rewind = await rewindToMessage({
      message,
      environmentId,
      threadId: activeThread.id,
      draftTarget: composerDraftTarget,
      composerHasPendingAttachments: composerRef.current?.hasPendingAttachments() === true,
      createAssetUrl: createAttachmentAssetUrl,
      goBack: () =>
        revertThreadToTurnCount({
          threadRef: routeThreadRef,
          turnCount,
          restoreFiles,
          // Keep the live checkpoint identity when command context refetches a bounded window.
          checkpoint: findRevertCheckpoint(serverProjection, turnCount),
          revertThreadCheckpoint,
        }),
    });
    setRewinding(false);
    if (rewind.error !== null) {
      if (
        canForkHere &&
        isSharedWorkspaceRestoreRefusal(rewind.cause) &&
        currentRouteThreadKeyRef.current === routeThreadKey
      ) {
        openRevertConfirm(routeThreadKey, { turnCount, messageId, filesRefused: true });
        return;
      }
      setThreadError(activeThread.id, rewind.error);
      return;
    }
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      const nextPrompt = rewind.prompt;
      promptRef.current = nextPrompt;
      composerRef.current?.resetCursorState({ prompt: nextPrompt, cursor: nextPrompt.length });
      requestAnimationFrame(() => {
        if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      });
    }
  };
  const onRevertToTurnCountStable = useStableCallback(onRevertToTurnCount);
  const onConfirmRevert = (turnCount: number, messageId: MessageId, restoreFiles: boolean) => {
    void onRevertToTurnCount(turnCount, messageId, restoreFiles);
  };
  const onConfirmRevertStable = useStableCallback(onConfirmRevert);

  /** Continues from before a message in a fork with its own worktree; this thread stays as it is. */
  const onForkFromMessage = async (turnCount: number, messageId: MessageId) => {
    const message = timelineMessages.find((message) => message.id === messageId);
    const checkpoint = canForkIntoWorktree
      ? findRewindForkCheckpoint(serverProjection, turnCount)
      : undefined;
    if (
      !activeThread ||
      activeEnvironmentUnavailable ||
      isRevertingCheckpoint ||
      message?.role !== "user" ||
      checkpoint === undefined
    )
      return;
    const sourcePathname = readSourcePathname();
    setThreadError(activeThread.id, null);
    setRewinding(true);
    if (!(await approveWorktree())) {
      setRewinding(false);
      return;
    }
    const forkRef = scopeThreadRef(environmentId, newThreadId());
    const rewind = await rewindToMessage({
      message,
      environmentId,
      threadId: forkRef.threadId,
      draftTarget: forkRef,
      composerHasPendingAttachments: false,
      createAssetUrl: createAttachmentAssetUrl,
      goBack: async () => {
        const fork = await createFork(forkRef, {
          sourceThreadId: activeThread.id,
          sourcePoint: { type: "checkpoint", checkpointId: checkpoint.id },
          workspace: "isolated",
        });
        if (!fork.created) throw fork.error;
        return [];
      },
    });
    setRewinding(false);
    if (rewind.error !== null) {
      setThreadError(activeThread.id, rewind.error);
      return;
    }
    await openForkFrom(sourcePathname, forkRef);
  };
  const onConfirmForkStable = useStableCallback((turnCount: number, messageId: MessageId) => {
    void onForkFromMessage(turnCount, messageId);
  });

  /** `onChosen` runs once the workspace is settled, and cancels the fork by returning false. */
  const onForkFromRun = async (
    run: { readonly sourceThreadId: ThreadId; readonly runId: RunId },
    menu: ForkMenuOrigin,
    onChosen: () => boolean = () => true,
  ) => {
    if (!activeThread || activeEnvironmentUnavailable) return;
    const sourcePathname = readSourcePathname();
    const [first, ...others] = forkWorkspaceChoices({
      ...forkContext,
      source: readThreadShell(scopeThreadRef(environmentId, run.sourceThreadId)) ?? activeThread,
    });
    const workspace =
      others.length === 0
        ? first
        : await readLocalApi()?.contextMenu.show(
            [first, ...others].map((id) => ({
              id,
              label: m(FORK_WORKSPACE_COPY[id].label),
              detail: m(FORK_WORKSPACE_COPY[id].description),
            })),
            menu.position,
            menu.source,
          );
    if (!workspace) return;
    if (workspace === "isolated" && !(await approveWorktree())) return;
    if (!onChosen()) return;
    const forkRef = scopeThreadRef(environmentId, newThreadId());
    const fork = await createFork(forkRef, {
      sourceThreadId: run.sourceThreadId,
      sourcePoint: { type: "run", runId: run.runId },
      workspace,
    });
    if (fork.created) await openForkFrom(sourcePathname, forkRef);
    else if (fork.error !== undefined) {
      setThreadError(
        activeThread.id,
        forkErrorMessage(fork.error, m) ?? m(msg("Failed to fork this response.")),
      );
    }
  };
  const onForkFromRunStable = useStableCallback(onForkFromRun);
  const onRevertTimelineTurn = (targetTurnCount: number, messageId: MessageId) => {
    void onRevertToTurnCountStable(targetTurnCount, messageId);
  };
  const onRevertTimelineTurnStable = useStableCallback(onRevertTimelineTurn);
  return {
    onConfirmForkStable,
    onConfirmRevertStable,
    onForkFromRunStable,
    onRevertTimelineTurnStable,
  };
}
