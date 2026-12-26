import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { answerNotSentMessage } from "@t3tools/client-runtime/state/needs-you-copy";
import { NEEDS_YOU_SETTLE_MS } from "@t3tools/client-runtime/state/needs-you-session";
import {
  answerFailure,
  type RequestAnswerHost,
} from "@t3tools/client-runtime/state/request-answer-host";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { part, plural, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useProject, useQuietThreadShellSelector, useThreadWorkspace } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { textDirection } from "../../textDirection";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { PendingApprovalCard } from "../chat/TimelinePendingApprovalRow";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../chat/usePendingThreadRequests";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

type ThreadEntry = Extract<NeedsYouEntry, { readonly requestId: unknown }>;

const selectModelSelection = (shell: EnvironmentThreadShell | null) => shell?.modelSelection;

/** One request of a thread, answered as the thread's own view answers it. */
function useThreadRequest(
  entry: ThreadEntry,
  pendingRequests: PendingThreadRequests,
  host: RequestAnswerHost,
) {
  const m = useMessages();
  const { environmentId, threadId } = entry;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const modelSelection = useQuietThreadShellSelector(threadRef, selectModelSelection);
  const problem = useRef<string | null>(null);
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection: { thread: { id: threadId, modelSelection } },
    pendingRequests,
    supportsQuestionAttachments: true,
    composerDraftTarget: threadRef,
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    promptRef: useRef(""),
    composerRef: useRef(null),
    setThreadError: (_threadId, error) => {
      problem.current = error;
    },
  });
  /** Undefined is an answer kept back before it was sent, which says why through the error. */
  const answer = async (
    send: () => Promise<AtomCommandResult<unknown, unknown> | undefined> | undefined,
  ) => {
    problem.current = null;
    const result = await send();
    host.settle(
      result === undefined
        ? (problem.current ?? answerNotSentMessage(m))
        : answerFailure(result, m),
    );
  };
  return { threadRef, requests, answer };
}

export function NeedsYouApproval({
  entry,
  approval,
  host,
}: {
  readonly entry: ThreadEntry;
  readonly approval: PendingThreadRequests["approvals"][number];
  readonly host: RequestAnswerHost;
}) {
  const { requests, answer } = useThreadRequest(
    entry,
    { approvals: [approval], userInputs: [] },
    host,
  );
  const canOperate = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  const respond = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (!host.begin(() => void respond(requestId, decision))) return;
    await answer(() => requests.onRespondToApproval(requestId, decision));
  };
  const shown = requests.activePendingApproval;
  if (shown === null) return null;
  return (
    <PendingApprovalCard
      approval={shown}
      environmentId={entry.environmentId}
      disabled={!canOperate || host.held}
      isResponding={requests.respondingRequestIds.includes(shown.requestId)}
      onRespondToApproval={respond}
    />
  );
}

export function NeedsYouQuestion({
  entry,
  question,
  host,
  onTyped,
}: {
  readonly entry: ThreadEntry;
  readonly question: PendingThreadRequests["userInputs"][number];
  readonly host: RequestAnswerHost;
  /** What the user typed so far, to give back should the question end before it is sent. */
  readonly onTyped: (text: string) => void;
}) {
  const gt = useGT();
  const { environmentId, threadId } = entry;
  const { threadRef, requests, answer } = useThreadRequest(
    entry,
    { approvals: [], userInputs: [question] },
    host,
  );
  const { activePendingUserInput: prompt } = requests;
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: prompt,
    supportsQuestionAttachments: true,
  });
  const progress = draft.activePendingProgress;
  const project = useProject(scopeProjectRef(environmentId, entry.projectId));
  const workspace = useThreadWorkspace(threadRef);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  // The next question of the same request has to be read as well.
  const [readFrom, setReadFrom] = useState(0);
  const read = useDeadlinePassed(readFrom);
  const held = host.held || !read || !canOperate;

  const drafts = Object.values(draft.activePendingDraftAnswers);
  const typed = drafts.flatMap(({ customAnswer }) => customAnswer?.trim() || []).join("\n\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the draft store is shared with the thread and drops the text once the question is over
  useEffect(() => {
    if (typed !== "") onTyped(typed);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- only new text is news
  }, [typed]);

  if (prompt === null || progress === null || progress.activeQuestion === null) return null;
  const active = progress.activeQuestion;
  const attachments = drafts.reduce((sum, { attachmentCount = 0 }) => sum + attachmentCount, 0);
  const step = (go: () => unknown) => {
    setReadFrom(Date.now() + NEEDS_YOU_SETTLE_MS);
    go();
  };
  const advance = async (): Promise<void> => {
    if (!progress.isLastQuestion) return step(requests.onAdvanceActivePendingUserInput);
    if (!host.begin(() => void advance())) return;
    await answer(requests.onAdvanceActivePendingUserInput);
  };
  const dismiss = async (requestId: RuntimeRequestId) => {
    if (!host.begin(() => void dismiss(requestId))) return;
    await answer(() => requests.onDismissUserInput(requestId));
  };
  return (
    <div className="flex flex-col gap-3">
      <ComposerBanner.Root detached>
        <ComposerPendingUserInputPanel
          pendingUserInputs={requests.pendingUserInputs}
          cwd={
            project
              ? projectScriptCwd({
                  project: { cwd: project.workspaceRoot },
                  worktreePath: workspace?.worktreePath ?? null,
                })
              : undefined
          }
          threadRef={threadRef}
          disabled={held}
          respondingRequestIds={requests.respondingRequestIds}
          answers={draft.activePendingDraftAnswers}
          questionIndex={draft.activePendingQuestionIndex}
          onToggleOption={requests.onSelectActivePendingUserInputOption}
          onAdvance={requests.onAdvanceActivePendingUserInput}
          onDismiss={(requestId) => void dismiss(requestId)}
          ownsAnswer={false}
        />
      </ComposerBanner.Root>
      {active.allowCustomAnswer === false ? null : (
        <Textarea
          rows={3}
          value={progress.customAnswer}
          dir={textDirection(progress.customAnswer) ?? "auto"}
          readOnly={requests.activePendingIsResponding || !canOperate}
          aria-label={gt`Your answer to ${{ question: active.header }}`}
          placeholder={active.options.length === 0 ? gt`Your answer` : gt`Or type your own answer`}
          onChange={(event) => {
            const text = event.currentTarget.value;
            requests.onChangeActivePendingUserInputCustomAnswer(active.id, text);
            if (text === "") onTyped("");
          }}
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {attachments === 0 ? null : (
          <span className="me-auto text-xs text-muted-foreground">
            {gt`${plural(
              { count: attachments },
              {
                one: part`${{ count: attachments }} attachment goes with it`,
                other: part`${{ count: attachments }} attachments go with it`,
              },
            )}`}
          </span>
        )}
        {progress.questionIndex > 0 ? (
          <Button
            size="sm"
            variant="outline"
            disabled={requests.activePendingIsResponding}
            onClick={() => step(requests.onPreviousActivePendingUserInputQuestion)}
          >
            {gt({ context: "button that goes to the previous question" })`Previous`}
          </Button>
        ) : null}
        <Button
          size="sm"
          data-answer="send"
          disabled={
            held ||
            requests.activePendingIsResponding ||
            (progress.isLastQuestion ? !progress.isComplete : !progress.canAdvance)
          }
          onClick={() => void advance()}
        >
          {!progress.isLastQuestion
            ? gt`Next question`
            : progress.questionIndex > 0
              ? gt`Submit answers`
              : gt`Submit answer`}
        </Button>
      </div>
    </div>
  );
}
