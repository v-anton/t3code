import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import {
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  markdownFieldsDirection,
  markdownProseDirection,
  textDirection,
  type TextDirection,
} from "@t3tools/shared/textDirection";
import { useNavigation } from "@react-navigation/native";
import { T } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { cn } from "../../lib/cn";
import { resolveMarkdownLinkPresentation } from "../../lib/markdownLinks";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { appAtomRegistry } from "../../state/atom-registry";
import { useLiveThreadLinkLabels } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import {
  fileRoutePathSegments,
  resolveFileLinkPath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { QuestionAttachments } from "./QuestionAttachments";

function proseDirectionStyle(text: string, setDirection: TextDirection | undefined) {
  const direction = textDirection(text);
  return {
    ...(direction ? { direction, writingDirection: direction } : null),
    textAlign: (direction === "rtl") === (setDirection === "rtl") ? "left" : "right",
  } as const;
}

function QuestionText(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly setDirection: TextDirection | undefined;
  readonly preserveSoftBreaks?: boolean;
}) {
  const styles = useMarkdownPreviewStyles();
  const markdown = useLiveThreadLinkLabels(props.markdown, props.environmentId);
  const navigation = useNavigation();
  const openPullRequest = useOpenPullRequest();
  const openLink = (href: string) => {
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind !== "file") {
      void openPullRequest(href);
      return;
    }
    const path = resolveFileLinkPath(
      props.workspaceRoot,
      link.path,
      appAtomRegistry.get(serverEnvironment.configValueAtom(props.environmentId))?.homeDirectory,
    );
    if (path === null) return;
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(
        projectPanelPath(resolveWorkspaceRelativeFilePath(props.workspaceRoot, path) ?? path),
      ),
      ...(link.line ? { line: String(link.line) } : {}),
    });
  };
  return (
    <SelectableMarkdownText
      markdown={markdown}
      textStyle={styles.nativeTextStyle}
      writingDirection={markdownProseDirection(markdown)}
      // Android's renderer aligns relative to each paragraph's direction.
      textAlign={
        Platform.OS === "android" ? undefined : props.setDirection === "rtl" ? "right" : "left"
      }
      onLinkPress={openLink}
      preserveSoftBreaks={props.preserveSoftBreaks}
    />
  );
}

/** What the agent asks, each question with its options and a place to type. */
export function PendingUserInputQuestions(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null;
  readonly pendingUserInput: PendingUserInput;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly disabled: boolean;
  /** Options do nothing for now, while text can already be typed. */
  readonly held?: boolean;
  /** The question whose options show the number that picks them. */
  readonly numberedQuestionId?: string | undefined;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const setDirection = markdownFieldsDirection(
    props.pendingUserInput.questions.flatMap((question) => [
      question.header,
      question.question,
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const optionsDisabled = props.disabled || props.held === true;
  return (
    <>
      {props.pendingUserInput.questions.map((question) => {
        const draft = props.drafts[question.id];
        return (
          <View key={question.id} className="gap-2 pt-1">
            <QuestionText
              markdown={question.question}
              environmentId={props.environmentId}
              threadId={props.threadId}
              workspaceRoot={props.workspaceRoot}
              setDirection={setDirection}
              preserveSoftBreaks
            />
            {question.header.trim() && question.header.trim() !== question.question.trim() ? (
              <Text
                textRole="footnote"
                className="font-t3-medium text-foreground-secondary"
                style={proseDirectionStyle(question.header, setDirection)}
              >
                {question.header}
              </Text>
            ) : null}
            {question.multiSelect ? (
              <Text textRole="footnote" className="text-foreground-secondary">
                <T>Select all that apply</T>
              </Text>
            ) : null}
            <ListSection>
              {question.options.map((option, index) => {
                const optionValue = option.value ?? option.label.trim();
                const selected = isPendingUserInputOptionSelected(question, draft, optionValue);
                const description =
                  option.description !== option.label ? option.description : undefined;
                return (
                  <View
                    key={optionValue}
                    className={index > 0 ? "border-t border-border-subtle" : undefined}
                  >
                    <Pressable
                      accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                      accessibilityState={{ checked: selected, disabled: optionsDisabled }}
                      disabled={optionsDisabled}
                      className={cn(
                        "min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle",
                        optionsDisabled && "opacity-45",
                      )}
                      onPress={() =>
                        props.onSelectOption(
                          props.pendingUserInput.requestId,
                          question,
                          optionValue,
                        )
                      }
                    >
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text
                          textRole="body"
                          style={proseDirectionStyle(option.label, setDirection)}
                        >
                          {option.label}
                        </Text>
                        {description ? (
                          <Text
                            textRole="footnote"
                            className="text-foreground-secondary"
                            style={proseDirectionStyle(description, setDirection)}
                          >
                            {description}
                          </Text>
                        ) : null}
                      </View>
                      <View
                        accessibilityElementsHidden
                        importantForAccessibility="no-hide-descendants"
                        className="size-6 items-center justify-center"
                      >
                        {selected ? (
                          <SymbolView
                            name="checkmark"
                            size={18}
                            tintColorClassName="accent-primary-text"
                            type="monochrome"
                            weight="semibold"
                          />
                        ) : question.id === props.numberedQuestionId && index < 9 ? (
                          <Text textRole="footnote" className="text-foreground-secondary">
                            {index + 1}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                    {option.preview ? (
                      <View className="px-4 pb-3">
                        <QuestionText
                          markdown={option.preview}
                          environmentId={props.environmentId}
                          threadId={props.threadId}
                          workspaceRoot={props.workspaceRoot}
                          setDirection={setDirection}
                          preserveSoftBreaks
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ListSection>
            {question.allowCustomAnswer !== false ? (
              <QuestionAttachments
                environmentId={props.environmentId}
                threadId={props.threadId}
                key={`${props.pendingUserInput.requestId}:${question.id}`}
                requestId={props.pendingUserInput.requestId}
                question={question}
                questions={props.pendingUserInput.questions}
                disabled={props.disabled}
                value={draft?.customAnswer ?? ""}
                onChangeText={(value) =>
                  props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
                }
                onInputFocusChange={props.onInputFocusChange}
              />
            ) : null}
          </View>
        );
      })}
    </>
  );
}
