import { useAtomValue } from "@effect/atom-react";
import {
  formatRelativeTimeSentence,
  workflowStartedAgo,
} from "@t3tools/client-runtime/relative-time";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  readWorkflowQuestion,
  workflowAnswer,
  workflowPausedBeat,
  workflowResultLines,
  workflowRunState,
  type WorkflowBeat,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  useWorkflowRunActions,
  WorkflowPauseCard,
  WorkflowQuestionCard,
} from "./WorkflowRequestCards.tsx";
import {
  Facts,
  useWorkflowSessionId,
  useWorkflowThreadTarget,
  workflowQueryError,
  workflowRunFeedOf,
  workflowToneColor,
  WorkflowChip,
} from "./WorkflowStepCard.tsx";
import {
  useOpenWorkflowThread,
  useWorkflowSubjectOpener,
  workflowSubjectLine,
} from "./WorkflowSubject.tsx";
import { WorkflowTimeline } from "./WorkflowTimeline.tsx";

function RunBody(props: { readonly environmentId: EnvironmentId; readonly node: WorkflowRunNode }) {
  const { environmentId, node } = props;
  const { run } = node;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const sessionId = useWorkflowSessionId(environmentId);
  const subjectOpener = useWorkflowSubjectOpener(environmentId);
  const threadTarget = useWorkflowThreadTarget(environmentId);
  const openThread = useOpenWorkflowThread();
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const detailError =
    detailResult._tag === "Failure" ? workflowQueryError(detailResult.cause, m) : null;
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const actions = useWorkflowRunActions(environmentId, run);
  const openSubject = run.subject === undefined ? null : subjectOpener(run.subject);
  const openStep = (step: string, title: string) =>
    navigation.push("WorkflowStep", { environmentId, runId: run.runId, step, title });

  const state = workflowRunState(node, m);
  const feed = detail === null ? null : workflowRunFeedOf(node, detail);
  const beats = (feed ?? []).flatMap((row) =>
    row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row],
  );
  const questionOf = (beat: WorkflowBeat) =>
    beat.kind === "ask" && beat.status === "running"
      ? (node.questions.find((question) => question.name === beat.name) ?? null)
      : null;
  const loose = node.questions.filter(
    (question) => !beats.some((beat) => questionOf(beat) === question),
  );
  const question = (asked: WorkflowQuestion, inline = false) => {
    const thread = asked.thread === null ? null : threadTarget(asked.thread);
    return (
      <WorkflowQuestionCard
        inline={inline}
        key={`question:${asked.name}`}
        environmentId={environmentId}
        question={asked}
        canAnswer={canAnswer}
        onOpenThread={
          thread === null ? null : () => openThread(thread, readWorkflowQuestion(asked).title)
        }
      />
    );
  };
  const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
  const pause = <WorkflowPauseCard key="pause" run={run} actions={actions} />;
  const ended = run.endedAt !== null;
  // A list sends a large result cut short; the run itself has all of it.
  const resultLines = workflowResultLines(detail?.run.result ?? run.result);
  // A result worth showing says more than the last answer it may only repeat.
  const lastAnswer = beats.findLast((beat) => beat.kind === "ask" && beat.status === "completed");
  const answered = lastAnswer === undefined ? null : workflowAnswer(lastAnswer.result);
  const resultSaysMore =
    resultLines.length > 0 &&
    !(resultLines.length === 1 && answered !== null && resultLines[0]?.value === answered.choice);

  return (
    <ScrollPage lazy gap={12} paddingTop={12} paddingBottom={24} paddingHorizontal={16}>
      <View key="header" layout={{ gap: 4, paddingLeft: 4, paddingRight: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <Text fontSize={18} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
            {run.title}
          </Text>
          <Text fontSize={14} fontWeight="medium" color={workflowToneColor(theme, state.tone)}>
            {state.word}
          </Text>
        </View>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <WorkflowChip name={run.workflow} />
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {formatRelativeTimeSentence(run.startedAt, workflowStartedAgo(run.workflow), m)}
          </Text>
        </View>
        {run.subject === undefined ? null : (
          <Pressable
            onPress={() => openSubject?.()}
            layout={{ alignSelf: "flex-start", paddingTop: 4 }}
          >
            <Text
              fontSize={14}
              color={openSubject === null ? theme.secondary : theme.primary}
              numberOfLines={1}
              iosRenderer="label"
            >
              {workflowSubjectLine(run.subject)}
            </Text>
          </Pressable>
        )}
      </View>
      {feed === null ? (
        <>
          <Text key="loading" fontSize={14} color={theme.muted} layout={{ paddingLeft: 4 }}>
            {detailError ?? m(msg("Loading the run's steps…"))}
          </Text>
          {/* What waits on a person comes with the run, not its steps, so it stays answerable. */}
          {run.status === "paused" ? pause : null}
          {node.questions.map((asked) => question(asked))}
        </>
      ) : feed.length === 0 && run.status === "paused" && loose.length === 0 ? (
        // Paused before any step: the pause is all there is to say.
        pause
      ) : (
        <View key="timeline" layout={{ gap: 16 }}>
          <WorkflowTimeline
            rows={feed}
            node={node}
            sessionId={sessionId}
            question={questionOf}
            loose={loose}
            renderQuestion={(asked) => question(asked, true)}
            pausedAt={pausedAt}
            pause={pause}
            onOpenStep={openStep}
          />
          {ended && run.status === "completed" && resultSaysMore ? (
            <View layout={{ gap: 8 }}>
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
              <Facts
                facts={resultLines.flatMap((line) =>
                  line.label === null ? [] : [{ label: line.label, value: line.value }],
                )}
              />
              {resultLines
                .filter((line) => line.label === null)
                .map((line) => (
                  <Text key={line.value} fontSize={14} color={theme.foreground}>
                    {line.value}
                  </Text>
                ))}
            </View>
          ) : null}
        </View>
      )}
      {!ended && actions.canCancel ? (
        <View key="cancel" layout={{ alignItems: "center" }}>
          <View>
            <Button
              tone="text"
              label={m(msg("Cancel run"))}
              disabled={actions.busy}
              onPress={() => void actions.cancel()}
            />
          </View>
        </View>
      ) : null}
    </ScrollPage>
  );
}

function CenteredMessage(props: { readonly title: string; readonly detail: string }) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingTop: 24,
        paddingBottom: 24,
        paddingLeft: insets.left + 24,
        paddingRight: insets.right + 24,
      }}
    >
      <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
        {props.title}
      </Text>
      <Text fontSize={14} color={theme.muted} textAlign="center">
        {props.detail}
      </Text>
    </View>
  );
}

/** apps/mobile's WorkflowRunRouteScreen: one run, read from top to bottom. */
export function WorkflowRunScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["WorkflowRun"];
  const { environmentId, runId } = params;
  const liveResult = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  // A run the list leaves out is read on its own: the list holds only the newest runs.
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const lookingUp =
    live !== null &&
    !live.runs.some((run) => run.runId === runId) &&
    detailResult._tag === "Initial";
  const snapshot =
    live === null || lookingUp
      ? null
      : withWorkflowRun(
          live,
          AsyncResult.getOrElse(detailResult, () => null),
        );
  const liveError = liveResult._tag === "Failure" ? workflowQueryError(liveResult.cause, m) : null;
  const unlistedError =
    detailResult._tag === "Failure" ? workflowQueryError(detailResult.cause, m) : null;
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === runId);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {snapshot === null ? (
        <CenteredMessage
          title={liveError === null ? m(msg("Loading the run…")) : m(msg("Could not load the run"))}
          detail={liveError ?? m(msg("One moment."))}
        />
      ) : node === undefined ? (
        <CenteredMessage
          title={m(msg("This run is not in the list"))}
          detail={unlistedError ?? m(msg("It may be older than the runs this server still lists."))}
        />
      ) : (
        <RunBody key={node.run.runId} environmentId={environmentId} node={node} />
      )}
    </View>
  );
}
