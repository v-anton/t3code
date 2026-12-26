import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { answerNotSentMessage } from "@t3tools/client-runtime/state/needs-you-copy";
import {
  buildPendingUserInputAnswers,
  pendingUserInputText,
  resolvePendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  answerFailure,
  type RequestAnswerHost,
} from "@t3tools/client-runtime/state/request-answer-host";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAnswerPresses } from "../../lib/useAnswerPresses.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  dismissUserInput,
  respondingRequestsAtom,
  selectUserInputOption,
  sendApprovalDecision,
  submitUserInput,
  userInputDrafts,
  userInputDraftsAtom,
} from "../../state/threadRequests.ts";
import { Button } from "../../ui/Button.tsx";
import { PendingUserInputQuestions } from "../thread/PendingUserInputQuestions.tsx";
import { Card, PendingApprovalCard } from "../thread/RequestCards.tsx";

type ThreadEntry = Extract<NeedsYouEntry, { readonly requestId: unknown }>;

/** Sends an answer and says what became of it. Undefined is one kept back before it was sent. */
async function sendThrough(
  host: RequestAnswerHost,
  send: () => Promise<AtomCommandResult<unknown, unknown> | undefined>,
  retry?: () => void,
): Promise<void> {
  if (!host.begin(retry ?? (() => void sendThrough(host, send)))) return;
  const result = await send();
  host.settle(result === undefined ? answerNotSentMessage(mNow) : answerFailure(result, mNow));
}

export function NeedsYouApproval(props: {
  readonly entry: ThreadEntry;
  readonly approval: ThreadPendingApproval;
  readonly host: RequestAnswerHost;
}) {
  const { entry, approval, host } = props;
  const ref = scopeThreadRef(entry.environmentId, entry.threadId);
  const canOperate = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  return (
    <PendingApprovalCard
      threadRef={ref}
      approval={approval}
      canOperate={canOperate}
      onRespond={(decision) =>
        void sendThrough(host, () => sendApprovalDecision(ref, approval.requestId, decision))
      }
      host={host}
    />
  );
}

export function NeedsYouQuestion(props: {
  readonly entry: ThreadEntry;
  readonly question: ThreadPendingUserInput;
  readonly host: RequestAnswerHost;
  /** Whether a hardware keyboard is in use, so the options show their numbers. */
  readonly numbered: boolean;
  /** What the user typed so far, to give back should the question end before it is sent. */
  readonly onTyped: (text: string) => void;
}) {
  const { entry, question, host, onTyped } = props;
  const m = useMessages();
  const ref = scopeThreadRef(entry.environmentId, entry.threadId);
  const canOperate = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  // The question whose options the number keys pick.
  const [current, setCurrent] = useState(0);
  const { questions } = question;
  const drafts = userInputDrafts(useAtomValue(userInputDraftsAtom), ref, question);
  const answers = buildPendingUserInputAnswers(questions, drafts);
  const responding = useAtomValue(respondingRequestsAtom)[question.requestId] === true;
  const held = host.held || responding || !canOperate;

  // The draft store is shared with the thread, and drops the text once the question is over.
  const typed = pendingUserInputText(drafts);
  useEffect(() => {
    if (typed !== "") onTyped(typed);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- only new text is news
  }, [typed]);

  const submit = () => {
    if (held || answers === null) return;
    void sendThrough(
      host,
      () => submitUserInput(ref, question),
      () => host.presses?.current?.send?.(),
    );
  };
  const dismiss = () => {
    if (held) return;
    void sendThrough(host, () => dismissUserInput(ref, question));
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
      selectUserInputOption(ref, question, asked, option.value ?? option.label.trim());
    },
  });

  return (
    <Card>
      <PendingUserInputQuestions
        threadRef={ref}
        request={question}
        drafts={drafts}
        disabled={host.status === "sending" || responding || !canOperate}
        held={host.held}
        numberedQuestionId={props.numbered ? questions[current]?.id : undefined}
        onTyped={(questionId, text) => {
          if (text.trim() === "") onTyped(pendingUserInputText({ ...drafts, [questionId]: {} }));
        }}
      />
      <Button
        label={questions.length === 1 ? m(msg("Submit answer")) : m(msg("Submit answers"))}
        fullWidth
        tone={answers === null ? "secondary" : "primary"}
        disabled={held || answers === null}
        onPress={submit}
      />
      {question.dismissible ? (
        <Button
          label={m(msg("Dismiss without answering"))}
          tone="text"
          fullWidth
          disabled={held}
          onPress={dismiss}
        />
      ) : null}
    </Card>
  );
}
