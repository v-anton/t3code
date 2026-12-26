import { useAtom, useAtomValue } from "@effect/atom-react";
import { askedAgo, formatRelativeTimeSentence } from "@t3tools/client-runtime/relative-time";
import {
  answerFailure,
  type RequestAnswerHost,
} from "@t3tools/client-runtime/state/request-answer-host";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  workflowReasonAtom,
  workflowReasonMissing,
} from "@t3tools/client-runtime/state/workflow-reasons";
import {
  readWorkflowQuestion,
  type WorkflowQuestionChoice,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { SEND_ANSWER_KEYS, useAnswerPresses } from "../../lib/useAnswerPresses.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { Card, plain, reportFailure } from "./WorkflowStepCard.tsx";

// Module-level, so the field is focused when it mounts and not again on each render.
function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

export function WorkflowQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly canAnswer: boolean;
  /** Null where this device cannot open the question's thread. */
  readonly onOpenThread: (() => void) | null;
  /** Under its step in the timeline, which already says that it asks. */
  readonly inline?: boolean;
  readonly host?: RequestAnswerHost;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { question, host } = props;
  const [reason, setReason] = useAtom(workflowReasonAtom(props.environmentId, question));
  // A reason typed elsewhere shows with the card, which must not bring up the keyboard for it.
  const [openedHere, setOpenedHere] = useState(false);
  const view = readWorkflowQuestion(question);
  const [busy, setBusy] = useState<string | null>(null);
  const armed = view.choices[host?.armed ?? -1]?.value ?? null;
  // The choice the keyboard sends: the picked one, or the one that waits for its reason.
  const sends = host === undefined ? null : (armed ?? reason?.for ?? null);
  const inactive = !props.canAnswer || host?.held === true;
  const choose = async ({ value: choice, requireReason }: WorkflowQuestionChoice) => {
    if (busy !== null || !props.canAnswer) return;
    const given = reason?.text.trim() ?? "";
    if (requireReason && given === "") {
      setOpenedHere(true);
      setReason({ for: choice, text: reason?.text ?? "" });
      host?.disarm();
      return;
    }
    const index = view.choices.findIndex((candidate) => candidate.value === choice);
    if (host && !host.begin(() => host.presses?.current?.option?.(index))) return;
    // Should it fail, the keyboard still sends the last choice made.
    if (reason !== null) setReason({ ...reason, for: choice });
    setBusy(choice);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerWorkflowQuestion,
      {
        environmentId: props.environmentId,
        input: {
          runId: question.runId,
          name: question.name,
          choice,
          ...(given === "" ? {} : { reason: given }),
        },
      },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Success") setReason(null);
    if (host) host.settle(answerFailure(result, mNow));
    else reportFailure(mNow(msg("Could not send the answer")), result);
  };
  const press = (choice: WorkflowQuestionChoice | undefined) => {
    if (choice !== undefined) void choose(choice);
  };
  useAnswerPresses(host, {
    send: () => press(view.choices.find((choice) => choice.value === sends)),
    option: (index) => press(view.choices[index]),
  });
  return (
    <Card tone="input">
      {props.inline === true ? null : (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={12} fontWeight="medium" color={theme.warningForeground}>
            {m(msg({ context: "workflow run status: it waits on a person" })`Needs you`)}
          </Text>
          <Text fontSize={12} color={theme.muted}>
            {formatRelativeTimeSentence(question.askedAt, askedAgo, m)}
          </Text>
        </View>
      )}
      <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
        {view.title}
      </Text>
      {view.body === null ? null : (
        <Text fontSize={14} color={theme.secondary}>
          {plain(view.body)}
        </Text>
      )}
      {view.links.map((link) => (
        <Button
          key={`${link.label}:${link.url}`}
          tone="text"
          label={link.label}
          onPress={() => openUrl(link.url)}
        />
      ))}
      <View layout={{ gap: 8, paddingTop: 4 }}>
        {view.choices.map((choice, index) => (
          <View key={choice.value} layout={{ gap: 4 }}>
            <Button
              label={choice.value}
              tone={
                (sends === null ? index === 0 : choice.value === sends) ? "primary" : "secondary"
              }
              fullWidth
              disabled={inactive || busy !== null}
              onPress={() => void choose(choice)}
            />
            {choice.description === null ? null : (
              <Text fontSize={12} color={theme.muted}>
                {choice.description}
              </Text>
            )}
          </View>
        ))}
        {armed === null ? null : (
          <Text fontSize={12} color={theme.foreground}>
            {`${m(msg`Answer ${{ armed }}? Press`)} ${SEND_ANSWER_KEYS}`}
          </Text>
        )}
        {reason === null ? null : (
          <View layout={{ gap: 4 }}>
            <View
              layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
              style={{
                background: theme.inputBackground,
                borderColor: theme.inputBorder,
                cornerRadius: 12,
              }}
            >
              <TextInput
                {...(openedHere ? { ref: focusOnMount } : {})}
                defaultValue={reason.text}
                placeholder={m(msg("Why, in a sentence. It goes with whichever answer you pick."))}
                onBeforeTextChange={(edit) =>
                  busy === null && host?.status !== "sending" && props.canAnswer
                    ? edit.proposedText
                    : edit.text
                }
                onTextChanged={(change) => setReason({ for: reason.for, text: change.text })}
                layout={{ height: 44 }}
              />
            </View>
            {!workflowReasonMissing(reason, view.choices) ? null : (
              <Text fontSize={12} color={theme.muted}>
                {m(msg`${{ choice: reason.for }} needs a reason.`)}
              </Text>
            )}
          </View>
        )}
        {props.onOpenThread === null ? null : (
          <Button tone="text" label={m(msg("Ask the agent first"))} onPress={props.onOpenThread} />
        )}
      </View>
      {props.canAnswer ? null : (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("This connection can read runs but not answer them."))}
        </Text>
      )}
    </Card>
  );
}

/** Resuming and cancelling one run, one at a time. */
export function useWorkflowRunActions(
  environmentId: EnvironmentId,
  run: WorkflowRun,
  host?: RequestAnswerHost,
) {
  const canResume = useAtomValue(serverEnvironment.resumeWorkflowRun.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const act = async (work: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    await work();
    acting.current = false;
    setBusy(false);
  };
  const send = async (again: "allow" | "decline", title: string) => {
    if (host && !host.begin(() => host.presses?.current?.[again]?.())) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      again === "allow" ? serverEnvironment.resumeWorkflowRun : serverEnvironment.cancelWorkflowRun,
      { environmentId, input: { runId: run.runId } },
      { reportFailure: false },
    );
    if (host) host.settle(answerFailure(result, mNow));
    else reportFailure(title, result);
  };
  return {
    busy,
    canResume: canResume && !run.retired,
    canCancel,
    resume: () => act(() => send("allow", mNow(msg("Could not resume the run")))),
    cancel: () =>
      act(async () => {
        const choice = await showAlert(
          mNow(msg("Cancel this run?")),
          mNow(msg("Its agents stop and the run cannot be resumed.")),
          [
            { title: mNow(msg("Keep it")), style: "cancel" },
            { title: mNow(msg("Cancel run")), style: "destructive" },
          ],
        );
        if (choice === 1) await send("decline", mNow(msg("Could not cancel the run")));
      }),
  };
}

export function WorkflowPauseCard(props: {
  readonly run: WorkflowRun;
  readonly actions: ReturnType<typeof useWorkflowRunActions>;
  readonly held?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { run, actions } = props;
  return (
    <Card tone="failed">
      <Text fontSize={14} fontWeight="medium" color={theme.danger}>
        {m(msg({ context: "workflow run status" })`Paused`)}
      </Text>
      <Text fontSize={14} color={theme.foreground}>
        {run.detail ?? m(msg("A step failed."))}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        {run.retired
          ? m(msg("It cannot go on until its workflow version is registered again."))
          : run.resumesAt === null
            ? m(msg("It waits for you to resume it."))
            : m(msg("It tries again by itself, or resume it now."))}
      </Text>
      <Button
        label={m(msg("Resume now"))}
        tone="primary"
        disabled={actions.busy || !actions.canResume || props.held === true}
        onPress={() => void actions.resume()}
      />
    </Card>
  );
}

/** A paused run away from its steps: why it stopped, and both ways to end the wait. */
export function WorkflowPausedRun(props: {
  readonly environmentId: EnvironmentId;
  readonly run: WorkflowRun;
  readonly host: RequestAnswerHost;
}) {
  const m = useMessages();
  const { run, host } = props;
  const actions = useWorkflowRunActions(props.environmentId, run, host);
  useAnswerPresses(host, {
    allow: () => actions.canResume && void actions.resume(),
    decline: () => actions.canCancel && void actions.cancel(),
  });
  return (
    <View layout={{ gap: 8 }}>
      <WorkflowPauseCard run={run} actions={actions} held={host.held} />
      {actions.canCancel ? (
        <Button
          tone="text"
          label={m(msg("Cancel run"))}
          fullWidth
          disabled={actions.busy || host.held}
          onPress={() => void actions.cancel()}
        />
      ) : null}
    </View>
  );
}
