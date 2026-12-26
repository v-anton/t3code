import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NeedsYouBody, NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { needsYouAsks } from "@t3tools/client-runtime/state/needs-you-copy";
import {
  type NeedsYouFocusStatus,
  type NeedsYouSession,
  needsYouAnswersFrom,
  needsYouStanding,
  needsYouTakesAnswer,
} from "@t3tools/client-runtime/state/needs-you-session";
import type {
  RequestAnswerHost,
  RequestAnswerPresses,
} from "@t3tools/client-runtime/state/request-answer-host";
import { workflowReasonAtom } from "@t3tools/client-runtime/state/workflow-reasons";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadGuestShare } from "@t3tools/contracts/guestShare";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Keyboard, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { Notice } from "../../components/ui/Notice";
import { cn } from "../../lib/cn";
import { useDeadlinePassed } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { needsYou } from "../../state/needsYou";
import { useEnvironmentPresentation } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentStatusText } from "../connection/environmentStatusText";
import { CopyTextButton } from "../threads/CopyTextButton";
import { LinkRequestCard } from "../threads/LinkRequestCard";
import { SecretRequestCard } from "../threads/SecretRequestCard";
import { MessageAttachmentList } from "../threads/ThreadFeed";
import { ThreadGuestPendingMessage } from "../threads/ThreadGuestShareBar";
import { WorkflowPausedRun, WorkflowQuestionCard } from "../workflows/WorkflowRequestCards";
import { useWorkflowThreadOpener } from "../workflows/WorkflowStepCard";
import { NeedsYouApproval, NeedsYouQuestion } from "./NeedsYouThreadRequest";

/** How long a body may take before its place shows that it is on its way. */
const SKELETON_REST_MS = 150;
const NO_REASON = Atom.make(null);

export interface NeedsYouActions {
  readonly begin: (entry: NeedsYouEntry, retry?: () => void) => boolean;
  readonly settle: (entry: NeedsYouEntry, error: string | null) => void;
  readonly retry: (entry: NeedsYouEntry) => void;
  readonly typed: (entry: NeedsYouEntry, text: string) => void;
  readonly next: () => void;
  /** Opens the entry where it lives: its thread, or its run. */
  readonly open: (entry: NeedsYouEntry) => void;
}

/** Whether this client may answer it at all. */
export function useCanAnswer(entry: NeedsYouEntry): boolean {
  const operates = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  const answersRuns = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(entry.environmentId),
  );
  const resumesRuns = useAtomValue(
    serverEnvironment.resumeWorkflowRun.permissionAtom(entry.environmentId),
  );
  switch (entry.kind) {
    case "workflow-question":
      return answersRuns;
    case "workflow-paused":
      return resumesRuns;
    // The cards say themselves what they need.
    case "card":
    case "action":
      return true;
    case "approval":
    case "question":
    case "guest":
      return operates;
  }
}

function Standing(props: {
  readonly message: string;
  readonly detail?: string | null;
  readonly failed?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <View className="gap-3">
      <Notice tone={props.failed ? "danger" : "default"} message={props.message} />
      {props.detail ? (
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {props.detail}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">{props.children}</View>
    </View>
  );
}

function AwayStanding(props: { readonly entry: NeedsYouEntry; readonly children: ReactNode }) {
  const gt = useGT();
  const m = useMessages();
  const { presentation } = useEnvironmentPresentation(props.entry.environmentId);
  const machine = presentation?.entry.target.label ?? gt`this machine`;
  return (
    <Standing
      message={gt`You can answer once ${{ machine }} is connected again.`}
      detail={presentation && environmentStatusText(presentation.connection, m)}
    >
      {props.children}
    </Standing>
  );
}

function BodySkeleton() {
  const gt = useGT();
  const [from] = useState(() => Date.now() + SKELETON_REST_MS);
  if (!useDeadlinePassed(from)) return null;
  return (
    <View accessible accessibilityLabel={gt`Loading`} className="gap-3">
      <View className="h-4 w-2/5 rounded bg-subtle" />
      <View className="h-24 rounded-[20px] bg-subtle" />
      <View className="h-11 rounded-full bg-subtle" />
    </View>
  );
}

/** What the user had typed when the request ended, to take elsewhere. */
function TypedText(props: { readonly text: string }) {
  const gt = useGT();
  return (
    <View className="gap-1 rounded-2xl border border-border bg-card px-3.5 py-3">
      <View className="flex-row items-center justify-between gap-2">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`You had typed`}
        </Text>
        <CopyTextButton
          accessibilityLabel={gt({ context: "verb, copy the text" })`Copy`}
          text={props.text}
          buttonSize={32}
          iconSize={16}
        />
      </View>
      <Text selectable textRole="body">
        {props.text}
      </Text>
    </View>
  );
}

/** The waiting messages of one guest. The keys act on the first, which waits longest. */
function GuestMessages(props: {
  readonly entry: Extract<NeedsYouEntry, { readonly kind: "guest" }>;
  readonly share: ThreadGuestShare;
  readonly host: RequestAnswerHost;
}) {
  const { entry, share, host } = props;
  const gt = useGT();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  return (
    <>
      {share.messages
        .filter((message) => message.status === "pending")
        .map((message, index) => (
          <GuestMessage
            key={message.id}
            threadRef={scopeThreadRef(entry.environmentId, entry.threadId)}
            guestName={share.guestName ?? gt`Guest`}
            message={message}
            bubbleMaxWidth="85%"
            renderAttachments={(attachments) => (
              <MessageAttachmentList
                attachments={attachments}
                environmentId={entry.environmentId}
                onPressPreview={setPreview}
                onPlaybackStart={Keyboard.dismiss}
              />
            )}
            host={host}
            first={index === 0}
          />
        ))}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}

function GuestMessage({
  first,
  host,
  ...message
}: Omit<ComponentProps<typeof ThreadGuestPendingMessage>, "host"> & {
  readonly host: RequestAnswerHost;
  readonly first: boolean;
}) {
  const presses = useRef<RequestAnswerPresses | null>(null);
  return <ThreadGuestPendingMessage {...message} host={first ? host : { ...host, presses }} />;
}

function RequestCard(props: {
  readonly entry: NeedsYouEntry;
  readonly body: NeedsYouBody | null;
  readonly host: RequestAnswerHost;
  readonly numbered: boolean;
  readonly canAnswer: boolean;
  readonly actions: NeedsYouActions;
}) {
  const { entry, body, host } = props;
  const navigation = useNavigation();
  const { colors } = useControlTheme();
  const threadOpener = useWorkflowThreadOpener(entry.environmentId, (thread) =>
    navigation.dispatch(StackActions.push("Thread", thread)),
  );
  switch (entry.kind) {
    case "workflow-question":
      return (
        <WorkflowQuestionCard
          environmentId={entry.environmentId}
          question={entry.question}
          canAnswer={props.canAnswer}
          onOpenThread={entry.question.thread && threadOpener(entry.question.thread)}
          host={host}
        />
      );
    case "workflow-paused":
      return <WorkflowPausedRun environmentId={entry.environmentId} run={entry.run} host={host} />;
    case "approval":
      return body?.kind === "approval" ? (
        <NeedsYouApproval entry={entry} approval={body.approval} host={host} />
      ) : null;
    case "question":
      return body?.kind === "question" ? (
        <NeedsYouQuestion
          entry={entry}
          question={body.question}
          host={host}
          numbered={props.numbered}
          onTyped={(text) => props.actions.typed(entry, text)}
        />
      ) : null;
    case "card": {
      if (body?.kind !== "secret" && body?.kind !== "link") return null;
      const Card = body.kind === "secret" ? SecretRequestCard : LinkRequestCard;
      return (
        <Card
          environmentId={entry.environmentId}
          projectedItem={{ item: body.item, visibility: "local" }}
          iconColor={colors["--color-icon-muted"]}
          host={host}
        />
      );
    }
    case "guest":
      return body?.kind === "guest" ? (
        <GuestMessages entry={entry} share={body.share} host={host} />
      ) : null;
    case "action":
      return null;
  }
}

/** The focused request: how it stands, then its own card. */
export function NeedsYouRequest(props: {
  readonly entry: NeedsYouEntry;
  readonly session: NeedsYouSession;
  /** Null for a card that is kept while another request shows. */
  readonly status: NeedsYouFocusStatus | null;
  readonly armed: number | null;
  readonly numbered: boolean;
  readonly presses: { current: RequestAnswerPresses | null };
  readonly actions: NeedsYouActions;
}) {
  const { entry, session, status, actions } = props;
  const gt = useGT();
  const m = useMessages();
  const bodyAtom = needsYou.bodyAtom(entry);
  const result = useAtomValue(bodyAtom);
  const body = Option.getOrNull(AsyncResult.value(result));
  const canAnswer = useCanAnswer(entry);
  const read = useDeadlinePassed(needsYouAnswersFrom(session, body));
  const reason = useAtomValue(
    entry.kind === "workflow-question"
      ? workflowReasonAtom(entry.environmentId, entry.question)
      : NO_REASON,
  );
  const shown = status !== null;
  const gone = status === "gone";
  const error = session.errors.get(entry.id);
  const typed = gone ? (session.typed.get(entry.id) ?? reason?.text ?? "").trim() : "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a request that ended takes no more typing, and the native field would keep its keyboard
  useEffect(() => {
    if (gone) Keyboard.dismiss();
  }, [gone]);

  const openButton = (
    <Button
      label={"runId" in entry ? gt`Open run` : gt`Open thread`}
      onPress={() => actions.open(entry)}
    />
  );
  const standing = () => {
    switch (needsYouStanding(entry, status, result, canAnswer)) {
      case "gone":
        return (
          <Standing
            failed={error !== undefined}
            message={
              error ??
              gt`This no longer waits for you. It was answered somewhere else, or it ended.`
            }
          >
            <Button
              label={gt({ context: "button that goes to the next request" })`Next`}
              tone="primary"
              disabled={!read}
              onPress={actions.next}
            />
          </Standing>
        );
      case "unreachable":
        return <AwayStanding entry={entry}>{openButton}</AwayStanding>;
      case "action":
        return (
          <Standing
            message={needsYouAsks(entry, null, m)}
            detail={gt`The agent goes on once you have done this. Nothing here needs an answer.`}
          >
            {openButton}
          </Standing>
        );
      case "not-resumable":
        return (
          <Standing
            message={gt`The agent that asked is gone, so this can no longer be answered here.`}
          >
            {openButton}
          </Standing>
        );
      case "failed":
        return (
          <Standing failed message={gt`Could not load this request.`}>
            <Button
              label={gt`Try again`}
              tone="primary"
              onPress={() => appAtomRegistry.refresh(bodyAtom)}
            />
            {openButton}
          </Standing>
        );
      case "loading":
        return <BodySkeleton />;
      case "unknown":
        return <Standing message={gt`This request cannot be shown here.`}>{openButton}</Standing>;
      case "read-only":
        return (
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`You can read this but not answer it here.`}
          </Text>
        );
      case null:
        return null;
    }
  };

  return (
    <View className="gap-4">
      {shown ? standing() : null}
      {!shown || gone || error === undefined ? null : (
        <Standing failed message={error}>
          <Button
            label={gt`Try again`}
            disabled={status !== "open"}
            onPress={() => actions.retry(entry)}
          />
        </Standing>
      )}
      {typed === "" ? null : <TypedText text={typed} />}
      {/* In one place whatever the state, so what is typed in it stays. */}
      <View
        pointerEvents={gone ? "none" : "auto"}
        accessibilityElementsHidden={gone}
        importantForAccessibility={gone ? "no-hide-descendants" : "auto"}
        className={cn(gone && "opacity-60")}
      >
        <RequestCard
          entry={entry}
          body={body}
          numbered={props.numbered}
          canAnswer={canAnswer}
          actions={actions}
          host={{
            held: !shown || !read || !needsYouTakesAnswer(session, body, Number.POSITIVE_INFINITY),
            armed: props.armed,
            begin: (retry) => actions.begin(entry, retry),
            settle: (failure) => actions.settle(entry, failure),
            ...(shown ? { presses: props.presses } : {}),
          }}
        />
      </View>
    </View>
  );
}
