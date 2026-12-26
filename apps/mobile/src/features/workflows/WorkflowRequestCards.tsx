import { useAtom, useAtomValue } from "@effect/atom-react";
import { askedAgo } from "@t3tools/client-runtime/relative-time";
import {
  answerFailure,
  type RequestAnswerHost,
} from "@t3tools/client-runtime/state/request-answer-host";
import {
  workflowReasonAtom,
  workflowReasonMissing,
} from "@t3tools/client-runtime/state/workflow-reasons";
import {
  readWorkflowQuestion,
  type WorkflowBeat,
  type WorkflowQuestionChoice,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun } from "@t3tools/contracts/workflow";
import { T, Var, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { SEND_ANSWER_KEYS, useAnswerPresses } from "../../lib/useAnswerPresses";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Card, plain, reportFailure } from "./WorkflowStepCard";

export function WorkflowQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly canAnswer: boolean;
  /** Null where this device cannot open the question's thread. */
  readonly onOpenThread: ((thread: NonNullable<WorkflowBeat["thread"]>) => void) | null;
  /** Under its step in the timeline, which already says that it asks. */
  readonly inline?: boolean;
  readonly host?: RequestAnswerHost;
}) {
  const { question, host } = props;
  const [reason, setReason] = useAtom(workflowReasonAtom(props.environmentId, question));
  // A reason typed elsewhere shows with the card, which must not bring up the keyboard for it.
  const [openedHere, setOpenedHere] = useState(false);
  const view = readWorkflowQuestion(question);
  const gt = useGT();
  const m = useMessages();
  const [busy, setBusy] = useState<string | null>(null);
  const answer = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "workflow answer",
    reportFailure: false,
  });
  const armed = view.choices[host?.armed ?? -1]?.value ?? null;
  // The choice the keyboard sends: the picked one, or the one that waits for its reason.
  const sends = host === undefined ? null : (armed ?? reason?.for ?? null);
  const inactive = !props.canAnswer || host?.held === true;
  const choose = async ({ value: choice, requireReason }: WorkflowQuestionChoice) => {
    if (busy !== null) return;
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
    const result = await answer({
      environmentId: props.environmentId,
      input: {
        runId: question.runId,
        name: question.name,
        choice,
        ...(given === "" ? {} : { reason: given }),
      },
    });
    setBusy(null);
    if (result._tag === "Success") setReason(null);
    if (host) host.settle(answerFailure(result, m));
    else reportFailure(gt`Could not send the answer`, result);
  };
  const press = (choice: WorkflowQuestionChoice | undefined) => {
    if (choice !== undefined && props.canAnswer) void choose(choice);
  };
  useAnswerPresses(host, {
    send: () => press(view.choices.find((choice) => choice.value === sends)),
    option: (index) => press(view.choices[index]),
  });
  const thread = question.thread;
  return (
    <Card tone="input">
      {props.inline === true ? null : (
        <View className="flex-row items-center gap-2">
          <Text className="font-t3-medium text-xs text-warning-foreground">
            {gt({ context: "workflow run status: it waits on a person" })`Needs you`}
          </Text>
          <Text className="text-xs text-foreground-muted">
            <RelativeTime timestamp={question.askedAt} sentence={askedAgo} />
          </Text>
        </View>
      )}
      <Text className="font-t3-medium text-base text-foreground">{view.title}</Text>
      {view.body === null ? null : (
        <Text className="text-sm text-foreground-secondary">{plain(view.body)}</Text>
      )}
      {view.links.map((link) => (
        <Button
          key={`${link.label}:${link.url}`}
          tone="text"
          label={link.label}
          onPress={() => void tryOpenExternalUrl(link.url)}
        />
      ))}
      <View className="gap-2 pt-1">
        {view.choices.map((choice, index) => (
          <View key={choice.value} className="gap-1">
            <Button
              label={choice.value}
              tone={
                (sends === null ? index === 0 : choice.value === sends) ? "primary" : "secondary"
              }
              fullWidth
              disabled={inactive || (busy !== null && busy !== choice.value)}
              loading={busy === choice.value}
              onPress={() => void choose(choice)}
            />
            {choice.description === null ? null : (
              <Text className="text-xs text-foreground-muted">{choice.description}</Text>
            )}
          </View>
        ))}
        {armed === null ? null : (
          <Text className="text-xs text-foreground">
            <T>
              Answer <Var>{armed}</Var>? Press
            </T>{" "}
            {SEND_ANSWER_KEYS}
          </Text>
        )}
        {reason === null ? null : (
          <View className="gap-1">
            <TextInput
              autoFocus={openedHere}
              value={reason.text}
              editable={busy === null && props.canAnswer}
              accessibilityLabel={gt`Reason for ${{ title: view.title }}`}
              placeholder={gt`Why, in a sentence. It goes with whichever answer you pick.`}
              onChangeText={(text) => setReason({ for: reason.for, text })}
            />
            {!workflowReasonMissing(reason, view.choices) ? null : (
              <Text className="text-xs text-foreground-muted">
                <T>
                  <Var>{reason.for}</Var> needs a reason.
                </T>
              </Text>
            )}
          </View>
        )}
        {thread === null || props.onOpenThread === null ? null : (
          <Button
            tone="text"
            label={gt`Ask the agent first`}
            onPress={() => props.onOpenThread?.(thread)}
          />
        )}
      </View>
      {props.canAnswer ? null : (
        <Text className="text-xs text-foreground-muted">
          <T>This connection can read runs but not answer them.</T>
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
  const gt = useGT();
  const m = useMessages();
  const canResume = useAtomValue(serverEnvironment.resumeWorkflowRun.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const resume = useAtomCommand(serverEnvironment.resumeWorkflowRun, {
    label: "workflow resume",
    reportFailure: false,
  });
  const cancel = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    label: "workflow cancel",
    reportFailure: false,
  });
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
  const send = async (action: typeof resume | typeof cancel, title: string) => {
    const again = action === resume ? "allow" : "decline";
    if (host && !host.begin(() => host.presses?.current?.[again]?.())) return;
    const result = await action({ environmentId, input: { runId: run.runId } });
    if (host) host.settle(answerFailure(result, m));
    else reportFailure(title, result);
  };
  return {
    busy,
    canResume: canResume && !run.retired,
    canCancel,
    resume: () => act(() => send(resume, gt`Could not resume the run`)),
    cancel: () =>
      act(async () => {
        const confirmed = await new Promise<boolean>((done) =>
          Dialog.alert(
            gt`Cancel this run?`,
            gt`Its agents stop and the run cannot be resumed.`,
            [
              { text: gt`Keep it`, style: "cancel", onPress: () => done(false) },
              { text: gt`Cancel run`, style: "destructive", onPress: () => done(true) },
            ],
            { onDismiss: () => done(false) },
          ),
        );
        if (confirmed) await send(cancel, gt`Could not cancel the run`);
      }),
  };
}

export function WorkflowPauseCard(props: {
  readonly run: WorkflowRun;
  readonly actions: ReturnType<typeof useWorkflowRunActions>;
  readonly held?: boolean;
}) {
  const { run, actions } = props;
  const gt = useGT();
  return (
    <Card tone="failed">
      <Text className="font-t3-medium text-sm text-danger-foreground">
        {gt({ context: "workflow run status" })`Paused`}
      </Text>
      <Text className="text-sm text-foreground">{run.detail ?? gt`A step failed.`}</Text>
      <Text className="text-xs text-foreground-muted">
        {run.retired
          ? gt`It cannot go on until its workflow version is registered again.`
          : run.resumesAt === null
            ? gt`It waits for you to resume it.`
            : gt`It tries again by itself, or resume it now.`}
      </Text>
      <Button
        label={gt`Resume now`}
        tone="primary"
        disabled={actions.busy || !actions.canResume || props.held}
        loading={actions.busy}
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
  const { run, host } = props;
  const gt = useGT();
  const actions = useWorkflowRunActions(props.environmentId, run, host);
  useAnswerPresses(host, {
    allow: () => actions.canResume && void actions.resume(),
    decline: () => actions.canCancel && void actions.cancel(),
  });
  return (
    <View className="gap-2">
      <WorkflowPauseCard run={run} actions={actions} held={host.held} />
      {actions.canCancel ? (
        <Button
          tone="text"
          label={gt`Cancel run`}
          disabled={actions.busy || host.held}
          onPress={() => void actions.cancel()}
        />
      ) : null}
    </View>
  );
}
