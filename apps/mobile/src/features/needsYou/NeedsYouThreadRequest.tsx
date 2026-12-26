import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { answerNotSentMessage } from "@t3tools/client-runtime/state/needs-you-copy";
import {
  type PendingUserInputDraftAnswer,
  resolvePendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  answerFailure,
  type RequestAnswerHost,
} from "@t3tools/client-runtime/state/request-answer-host";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { useAnswerPresses } from "../../lib/useAnswerPresses";
import { useProject, useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useThreadRequests } from "../../state/use-selected-thread-requests";
import { useThreadWorktreePath } from "../../state/use-thread-detail";
import { PendingApprovalCard } from "../threads/PendingApprovalCard";
import { PendingUserInputQuestions } from "../threads/PendingUserInputQuestions";

type ThreadEntry = Extract<NeedsYouEntry, { readonly requestId: unknown }>;

const selectModelSelection = (shell: EnvironmentThreadShell | null) => shell?.modelSelection;

/** One request of a thread, answered as the thread's own screen answers it. */
function useThreadRequest(entry: ThreadEntry, pendingRequests: PendingThreadRequests) {
  const { environmentId, threadId } = entry;
  const modelSelection = useQuietThreadShellSelector(
    scopeThreadRef(environmentId, threadId),
    selectModelSelection,
  );
  return useThreadRequests(
    modelSelection === undefined ? null : { environmentId, id: threadId, modelSelection },
    pendingRequests,
  );
}

/** Sends an answer the host lets through, and the same one again when it asks for it. */
function sendThrough(
  host: RequestAnswerHost,
  send: () => Promise<AtomCommandResult<unknown, unknown> | undefined>,
  settled: (result: AtomCommandResult<unknown, unknown> | undefined) => string | null,
  retry?: () => void,
) {
  const attempt = async () => {
    if (!host.begin(retry ?? (() => void attempt()))) return;
    host.settle(settled(await send()));
  };
  return attempt();
}

/** Why an answer did not land. Undefined is one kept back before it was sent. */
function useSettled() {
  const m = useMessages();
  return (result: AtomCommandResult<unknown, unknown> | undefined) =>
    result === undefined ? answerNotSentMessage(m) : answerFailure(result, m);
}

export function NeedsYouApproval(props: {
  readonly entry: ThreadEntry;
  readonly approval: PendingThreadRequests["approvals"][number];
  readonly host: RequestAnswerHost;
}) {
  const { entry, host } = props;
  const requests = useThreadRequest(entry, { approvals: [props.approval], userInputs: [] });
  const canOperate = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  const settled = useSettled();
  return (
    <PendingApprovalCard
      environmentId={entry.environmentId}
      canOperateThread={canOperate}
      approval={props.approval}
      respondingApprovalId={requests.respondingApprovalId}
      onRespond={(requestId, decision) =>
        sendThrough(host, () => requests.onRespondToApproval(requestId, decision), settled)
      }
      host={host}
    />
  );
}

export function NeedsYouQuestion(props: {
  readonly entry: ThreadEntry;
  readonly question: PendingThreadRequests["userInputs"][number];
  readonly host: RequestAnswerHost;
  /** Whether a hardware keyboard is in use, so the options show their numbers. */
  readonly numbered: boolean;
  /** What the user typed so far, to give back should the question end before it is sent. */
  readonly onTyped: (text: string) => void;
}) {
  const { entry, question, host, onTyped } = props;
  const { environmentId, threadId } = entry;
  const gt = useGT();
  const requests = useThreadRequest(entry, { approvals: [], userInputs: [question] });
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const project = useProject(scopeProjectRef(environmentId, entry.projectId));
  const worktreePath = useThreadWorktreePath(scopeThreadRef(environmentId, threadId));
  const settled = useSettled();
  // The question whose options the number keys pick.
  const [current, setCurrent] = useState(0);
  const { requestId, questions } = question;
  const drafts = requests.activePendingUserInputDrafts;
  const answers = requests.activePendingUserInputAnswers;
  const responding = requests.respondingUserInputId === requestId;
  const held = host.held || responding || !canOperate;

  const typed = Object.values(drafts)
    .flatMap(({ customAnswer }: PendingUserInputDraftAnswer) => customAnswer?.trim() || [])
    .join("\n\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the draft store is shared with the thread and drops the text once the question is over
  useEffect(() => {
    if (typed !== "") onTyped(typed);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- only new text is news
  }, [typed]);

  const submit = () => {
    if (held || answers === null) return;
    void sendThrough(host, requests.onSubmitUserInput, settled, () =>
      host.presses?.current?.send?.(),
    );
  };
  const dismiss = () => {
    if (held) return;
    void sendThrough(host, requests.onDismissUserInput, settled);
  };
  useAnswerPresses(host, {
    send: () => {
      const unanswered = questions.findIndex(
        (each) => resolvePendingUserInputAnswer(each, drafts[each.id]) === null,
      );
      if (unanswered === -1) submit();
      else setCurrent(unanswered);
    },
    option: (index) => {
      const asked = questions[current];
      const option = asked?.options[index];
      if (held || !asked || !option) return;
      requests.onSelectUserInputOption(requestId, asked, option.value ?? option.label.trim());
    },
  });

  return (
    <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <PendingUserInputQuestions
        environmentId={environmentId}
        threadId={threadId}
        workspaceRoot={worktreePath ?? project?.workspaceRoot ?? null}
        pendingUserInput={question}
        drafts={drafts}
        disabled={responding || !canOperate}
        held={host.held}
        numberedQuestionId={props.numbered ? questions[current]?.id : undefined}
        onSelectOption={requests.onSelectUserInputOption}
        onChangeCustomAnswer={(id, questionId, text) => {
          requests.onChangeUserInputCustomAnswer(id, questionId, text);
          const others = Object.entries(drafts).some(
            ([key, { customAnswer }]: [string, PendingUserInputDraftAnswer]) =>
              key !== questionId && customAnswer?.trim(),
          );
          if (text === "" && !others) onTyped("");
        }}
      />
      <Button
        label={questions.length === 1 ? gt`Submit answer` : gt`Submit answers`}
        fullWidth
        tone={answers === null ? "secondary" : "primary"}
        disabled={held || answers === null}
        loading={responding}
        onPress={submit}
      />
      {question.dismissible ? (
        <Button
          label={gt`Dismiss without answering`}
          tone="text"
          disabled={held}
          onPress={dismiss}
        />
      ) : null}
    </View>
  );
}
