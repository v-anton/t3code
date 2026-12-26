import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { NeedsYouBody, NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { needsYouAsks, noLongerWaitsReason } from "@t3tools/client-runtime/state/needs-you-copy";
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
import { readWorkflowQuestion } from "@t3tools/client-runtime/workflows";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { needsYou } from "../../state/needsYou.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { useDeadlinePassed } from "../../state/threadList.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { environmentStatusText } from "../settings/environmentStatus.ts";
import { SecretRequestCard } from "../thread/AgentRequestCards.tsx";
import { useTimelineEmbedWidth } from "../thread/embedWidth.ts";
import { LinkRequestCard } from "../thread/LinkRequestCard.tsx";
import { GuestMessageAttachments } from "../thread/MessageAttachments.tsx";
import { ThreadGuestPendingMessage } from "../thread/ThreadGuestShareBar.tsx";
import { WorkflowPausedRun, WorkflowQuestionCard } from "../workflows/WorkflowRequestCards.tsx";
import { Card, useWorkflowThreadTarget } from "../workflows/WorkflowStepCard.tsx";
import { useOpenWorkflowThread } from "../workflows/WorkflowSubject.tsx";
import { NeedsYouApproval, NeedsYouQuestion } from "./NeedsYouThreadRequest.tsx";

const SKELETON_REST_MS = 150;
const COPIED_MS = 2_000;
const NO_REASON = Atom.make(null);
// A guest's bubble leaves the start free and pads its content.
const GUEST_BUBBLE_INSET = 56 + 2 * 15;

export interface NeedsYouActions {
  readonly begin: (entry: NeedsYouEntry, retry?: () => void) => boolean;
  readonly disarm: () => void;
  readonly settle: (entry: NeedsYouEntry, error: string | null) => void;
  readonly retry: (entry: NeedsYouEntry) => void;
  readonly typed: (entry: NeedsYouEntry, text: string) => void;
  readonly next: () => void;
  readonly open: (entry: NeedsYouEntry) => void;
}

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
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <View layout={{ gap: 12 }}>
      <Card {...(props.failed ? { tone: "failed" } : {})}>
        <Text fontSize={size("footnote")} color={props.failed ? theme.danger : theme.foreground}>
          {props.message}
        </Text>
      </Card>
      {props.detail ? (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          layout={{ paddingLeft: 4, paddingRight: 4 }}
        >
          {props.detail}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{props.children}</View>
    </View>
  );
}

function AwayStanding(props: { readonly entry: NeedsYouEntry; readonly children: ReactNode }) {
  const m = useMessages();
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.entry.environmentId),
  );
  const machine = presentation?.entry.target.label ?? m(msg("this machine"));
  return (
    <Standing
      message={m(msg`You can answer once ${{ machine }} is connected again.`)}
      detail={presentation && environmentStatusText(presentation.connection, m)}
    >
      {props.children}
    </Standing>
  );
}

function BodySkeleton() {
  const theme = useTheme();
  const m = useMessages();
  const [from] = useState(() => Date.now() + SKELETON_REST_MS);
  if (!useDeadlinePassed(from)) return null;
  const background = theme.subtle;
  return (
    <View layout={{ gap: 12 }}>
      <View layout={{ width: "40%", height: 16 }} style={{ background, cornerRadius: 4 }} />
      <View layout={{ height: 96 }} style={{ background, cornerRadius: 20 }} />
      <View layout={{ height: 44 }} style={{ background, cornerRadius: 22 }} />
      <Text fontSize={12} color="#00000000" numberOfLines={1} iosRenderer="label">
        {m(msg("Loading"))}
      </Text>
    </View>
  );
}

/** What the user had typed when the request ended, to take elsewhere. */
function TypedText(props: { readonly text: string }) {
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  const [copiedUntil, setCopiedUntil] = useState(0);
  const copied = !useDeadlinePassed(copiedUntil);
  return (
    <Card>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={size("footnote")}
          fontWeight="medium"
          color={theme.muted}
          layout={{ flex: 1 }}
        >
          {m(msg("You had typed"))}
        </Text>
        <Pressable
          accessibilityTitle={m(msg({ context: "verb, copy the text" })`Copy`)}
          onPress={() => {
            copyText(props.text);
            setCopiedUntil(Date.now() + COPIED_MS);
          }}
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon
            name={copied ? "checkmark" : "doc.on.doc"}
            size={16}
            color={copied ? theme.foreground : theme.iconMuted}
          />
        </Pressable>
      </View>
      <Text fontSize={size("body")} color={theme.foreground}>
        {props.text}
      </Text>
    </Card>
  );
}

/** The waiting messages of one guest. The keys act on the first, which waits longest. */
function GuestMessages(props: {
  readonly entry: Extract<NeedsYouEntry, { readonly kind: "guest" }>;
  readonly share: ThreadGuestShare;
  readonly host: RequestAnswerHost;
}) {
  const { entry, share, host } = props;
  const { presses, ...withoutKeys } = host;
  const m = useMessages();
  const maxWidth = useTimelineEmbedWidth() - GUEST_BUBBLE_INSET;
  const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
  return share.messages
    .filter((message) => message.status === "pending")
    .map((message, index) => (
      <ThreadGuestPendingMessage
        key={message.id}
        threadRef={threadRef}
        guestName={share.guestName ?? m(msg("Guest"))}
        message={message}
        renderAttachments={(attachments) => (
          <GuestMessageAttachments
            threadRef={threadRef}
            attachments={attachments}
            maxWidth={maxWidth}
          />
        )}
        host={presses && index === 0 ? host : withoutKeys}
      />
    ));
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
  const threadTarget = useWorkflowThreadTarget(entry.environmentId);
  const openThread = useOpenWorkflowThread();
  switch (entry.kind) {
    case "workflow-question": {
      const { question } = entry;
      const thread = question.thread && threadTarget(question.thread);
      return (
        <WorkflowQuestionCard
          environmentId={entry.environmentId}
          question={question}
          canAnswer={props.canAnswer}
          onOpenThread={thread && (() => openThread(thread, readWorkflowQuestion(question).title))}
          host={host}
        />
      );
    }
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
      const RequestedCard = body.kind === "secret" ? SecretRequestCard : LinkRequestCard;
      return (
        <RequestedCard
          environmentId={entry.environmentId}
          projectedItem={{ item: body.item, visibility: "local" }}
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
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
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
  const held = !shown || !read || !needsYouTakesAnswer(session, body, Number.POSITIVE_INFINITY);
  const gone = status === "gone";
  const error = session.errors.get(entry.id);
  const typed = gone ? (session.typed.get(entry.id) ?? reason?.text ?? "").trim() : "";
  // A request that ended takes no more typing, and the native field would keep its keyboard.
  useEffect(() => {
    if (gone) dismissKeyboard();
  }, [gone]);

  const openButton = (
    <Button
      label={"runId" in entry ? m(msg("Open run")) : m(msg("Open thread"))}
      onPress={() => actions.open(entry)}
    />
  );
  const standing = () => {
    switch (needsYouStanding(entry, status, result, canAnswer)) {
      case "gone":
        return (
          <Standing failed={error !== undefined} message={error ?? noLongerWaitsReason(m)}>
            <Button
              label={m(msg({ context: "button that goes to the next request" })`Next`)}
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
            detail={m(
              msg("The agent goes on once you have done this. Nothing here needs an answer."),
            )}
          >
            {openButton}
          </Standing>
        );
      case "not-resumable":
        return (
          <Standing
            message={m(
              msg("The agent that asked is gone, so this can no longer be answered here."),
            )}
          >
            {openButton}
          </Standing>
        );
      case "failed":
        return (
          <Standing failed message={m(msg("Could not load this request."))}>
            <Button
              label={m(msg("Try again"))}
              tone="primary"
              onPress={() => appAtomRegistry.refresh(bodyAtom)}
            />
            {openButton}
          </Standing>
        );
      case "loading":
        return <BodySkeleton />;
      case "unknown":
        return (
          <Standing message={m(msg("This request cannot be shown here."))}>{openButton}</Standing>
        );
      case "read-only":
        return (
          <Text fontSize={size("footnote")} color={theme.muted}>
            {m(msg("You can read this but not answer it here."))}
          </Text>
        );
      case null:
        return null;
    }
  };

  return (
    <View layout={{ gap: 16 }}>
      {shown ? standing() : null}
      {!shown || gone || error === undefined ? null : (
        <Standing failed message={error}>
          <Button
            label={m(msg("Try again"))}
            disabled={held}
            onPress={() => actions.retry(entry)}
          />
        </Standing>
      )}
      {typed === "" ? null : <TypedText text={typed} />}
      {/* In one place whatever the state, so what is typed in it stays. */}
      <View isUserInteractionEnabled={!gone} style={{ opacity: gone ? 0.6 : 1 }}>
        <RequestCard
          entry={entry}
          body={body}
          numbered={props.numbered}
          canAnswer={canAnswer}
          actions={actions}
          host={{
            status,
            held,
            armed: props.armed,
            disarm: actions.disarm,
            begin: (retry) => actions.begin(entry, retry),
            settle: (failure) => actions.settle(entry, failure),
            ...(shown ? { presses: props.presses } : {}),
          }}
        />
      </View>
    </View>
  );
}
