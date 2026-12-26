import { useAtomValue } from "@effect/atom-react";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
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
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironment } from "../../state/environments";
import { needsYou } from "../../state/needsYou";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import type { ChatFileAttachment } from "../../types";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { GuestMessageList } from "../chat/GuestShareControls";
import { LinkRequestCard } from "../chat/LinkRequestCard";
import { SecretRequestCard } from "../chat/SecretRequestCard";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  WorkflowPausedRun,
  WorkflowQuestionCard,
  type WorkflowThreadTarget,
} from "../workflows/WorkflowRunFeed";
import { NeedsYouApproval, NeedsYouQuestion } from "./NeedsYouThreadRequest";

/** How long a body may take before its place shows that it is on its way. */
const SKELETON_REST_MS = 150;
const NO_REASON = Atom.make(null);

export interface NeedsYouActions {
  readonly begin: (entry: NeedsYouEntry, retry?: () => void) => boolean;
  readonly disarm: () => void;
  readonly settle: (entry: NeedsYouEntry, error: string | null) => Promise<void>;
  readonly retry: (entry: NeedsYouEntry) => void;
  readonly typed: (entry: NeedsYouEntry, text: string) => void;
  /** The request shows something new to read, so answers rest again. */
  readonly rest: () => void;
  readonly next: () => void;
  /** Opens the entry where it lives: its thread, or its run. */
  readonly open: (entry: NeedsYouEntry) => void;
  readonly openFile: (entry: NeedsYouEntry, attachment: ChatFileAttachment) => void;
  readonly openAgent: (entry: NeedsYouEntry, thread: WorkflowThreadTarget) => void;
}

function Notice({
  children,
  action,
}: {
  readonly children: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-sm">
      <p className="min-w-0 flex-1">{children}</p>
      {action}
    </div>
  );
}

function OpenButton({
  entry,
  onOpen,
}: {
  readonly entry: NeedsYouEntry;
  readonly onOpen: () => void;
}) {
  return (
    <Button size="sm" variant="outline" onClick={onOpen}>
      {"runId" in entry ? <T>Open run</T> : <T>Open thread</T>}
    </Button>
  );
}

function BodySkeleton() {
  const [from] = useState(() => Date.now() + SKELETON_REST_MS);
  const gt = useGT();
  if (!useDeadlinePassed(from)) return null;
  return (
    <div role="status" aria-label={gt`Loading`} className="flex flex-col gap-3">
      <Skeleton className="h-4 w-2/5" />
      <Skeleton shape="card" className="h-24" />
      <Skeleton className="ms-auto h-7 w-40" />
    </div>
  );
}

/** What the user had typed when the request ended, to take elsewhere. */
function TypedText({ text }: { readonly text: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div className="rounded-lg border px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          <T>You had typed</T>
        </span>
        <Button size="xs" variant="ghost" onClick={() => copyToClipboard(text)}>
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {isCopied
            ? gt({ context: "past tense, the text is on the clipboard" })`Copied`
            : gt({ context: "verb, copy the text" })`Copy`}
        </Button>
      </div>
      <p dir="auto" className="mt-1 text-sm whitespace-pre-wrap select-text wrap-anywhere">
        {text}
      </p>
    </div>
  );
}

function AwayNotice({
  environmentId,
  action,
}: {
  readonly environmentId: EnvironmentId;
  readonly action: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const environment = useEnvironment(environmentId);
  const machine = environment?.label ?? gt`this machine`;
  return (
    <Notice action={action}>
      {gt`You can answer once ${{ machine }} is connected again.`}
      {environment === null ? null : (
        <span className="block text-xs text-muted-foreground">
          {connectionStatusText(environment.connection, m)}
        </span>
      )}
    </Notice>
  );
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

function RequestCard({
  entry,
  body,
  host,
  actions,
}: {
  readonly entry: NeedsYouEntry;
  readonly body: NeedsYouBody | null;
  readonly host: RequestAnswerHost;
  readonly actions: NeedsYouActions;
}) {
  const [image, setImage] = useState<ExpandedImagePreview | null>(null);
  switch (entry.kind) {
    case "workflow-question":
      return (
        <WorkflowQuestionCard
          environmentId={entry.environmentId}
          question={entry.question}
          host={host}
          onOpenThread={(thread) => actions.openAgent(entry, thread)}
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
          onStep={actions.rest}
          onTyped={(text) => actions.typed(entry, text)}
        />
      ) : null;
    case "card":
      return body?.kind === "secret" ? (
        <SecretRequestCard
          environmentId={entry.environmentId}
          item={body.item}
          visibility="local"
          host={host}
        />
      ) : body?.kind === "link" ? (
        <LinkRequestCard
          environmentId={entry.environmentId}
          item={body.item}
          visibility="local"
          host={host}
        />
      ) : null;
    case "guest":
      return body?.kind === "guest" ? (
        <>
          <GuestMessageList
            threadRef={scopeThreadRef(entry.environmentId, entry.threadId)}
            share={body.share}
            host={host}
            onImageExpand={setImage}
            onFileOpen={(attachment) => actions.openFile(entry, attachment)}
          />
          {image === null ? null : (
            <ExpandedImageDialog preview={image} onClose={() => setImage(null)} />
          )}
        </>
      ) : null;
    case "action":
      return null;
  }
}

/** The focused request: how it stands, then its own card. */
export function NeedsYouRequest({
  entry,
  session,
  status,
  armed,
  presses,
  actions,
}: {
  readonly entry: NeedsYouEntry;
  readonly session: NeedsYouSession;
  /** Null for a card that is kept while another request shows. */
  readonly status: NeedsYouFocusStatus | null;
  readonly armed: number | null;
  readonly presses: RequestAnswerPresses;
  readonly actions: NeedsYouActions;
}) {
  const gt = useGT();
  const m = useMessages();
  const bodyAtom = needsYou.bodyAtom(entry);
  const result = useAtomValue(bodyAtom);
  const body = Option.getOrNull(AsyncResult.value(result));
  const canAnswer = useCanAnswer(entry);
  const read = useDeadlinePassed(needsYouAnswersFrom(session, body));
  const held =
    status === null || !read || !needsYouTakesAnswer(session, body, Number.POSITIVE_INFINITY);
  const reason = useAtomValue(
    entry.kind === "workflow-question"
      ? workflowReasonAtom(entry.environmentId, entry.question)
      : NO_REASON,
  );
  const standing = needsYouStanding(entry, status, result, canAnswer);
  const gone = standing === "gone";
  const away = standing === "unreachable";
  const openButton = <OpenButton entry={entry} onOpen={() => actions.open(entry)} />;
  const typed = gone ? (session.typed.get(entry.id) ?? reason?.text ?? "").trim() : "";
  const error = session.errors.get(entry.id);

  const notice = () => {
    switch (standing) {
      case "gone":
        return (
          <Notice
            action={
              <Button size="sm" disabled={!read} onClick={actions.next}>
                {gt({ context: "button that goes to the next request" })`Next`}
              </Button>
            }
          >
            {error === undefined ? (
              noLongerWaitsReason(m)
            ) : (
              <span role="alert" className="text-destructive-foreground">
                {error}
              </span>
            )}
          </Notice>
        );
      case "unreachable":
        return <AwayNotice environmentId={entry.environmentId} action={openButton} />;
      case "action":
        return (
          <Notice action={openButton}>
            {needsYouAsks(entry, null, m)}
            <span className="block text-xs text-muted-foreground">
              <T>The agent goes on once you have done this. Nothing here needs an answer.</T>
            </span>
          </Notice>
        );
      case "not-resumable":
        return (
          <Notice action={openButton}>
            <T>The agent that asked is gone, so this can no longer be answered here.</T>
          </Notice>
        );
      case "failed":
        return (
          <Notice
            action={
              <span className="flex gap-2">
                <Button size="sm" onClick={() => appAtomRegistry.refresh(bodyAtom)}>
                  <T>Try again</T>
                </Button>
                {openButton}
              </span>
            }
          >
            <T>Could not load this request.</T>
          </Notice>
        );
      case "loading":
        return <BodySkeleton />;
      case "unknown":
        return (
          <Notice action={openButton}>
            <T>This request cannot be shown here.</T>
          </Notice>
        );
      case "read-only":
        return (
          <p className="text-sm text-muted-foreground">
            <T>You can read this but not answer it here.</T>
          </p>
        );
      case null:
        return null;
    }
  };

  return (
    <>
      {notice()}
      {error === undefined || gone || away ? null : (
        <Notice
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={held}
              onClick={() => actions.retry(entry)}
            >
              <T>Try again</T>
            </Button>
          }
        >
          <span role="alert" className="text-destructive-foreground">
            {error}
          </span>
        </Notice>
      )}
      {typed === "" ? null : <TypedText text={typed} />}
      {/* In one place whatever the state, so what is typed in it stays. */}
      <div inert={gone || away} className={cn((gone || away) && "opacity-60")}>
        <RequestCard
          entry={entry}
          body={body}
          host={{
            status,
            held,
            armed,
            disarm: actions.disarm,
            ...(status === null ? {} : { presses: { current: presses } }),
            begin: (retry) => actions.begin(entry, retry),
            settle: (failure) => void actions.settle(entry, failure),
          }}
          actions={actions}
        />
      </div>
    </>
  );
}
