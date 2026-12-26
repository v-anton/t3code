import {
  isPendingUserInputOptionSelected,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { selectUserInputOption, setUserInputCustomAnswer } from "../../state/threadRequests.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

const NOOP_SELECT = () => {};

/** What the agent asks, each question with its options and a place to type. */
export function PendingUserInputQuestions(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly disabled: boolean;
  /** Options do nothing for now, while text can already be typed. */
  readonly held?: boolean;
  /** The question whose options show the number that picks them. */
  readonly numberedQuestionId?: string | undefined;
  readonly onTyped?: (questionId: string, text: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { request, drafts } = props;
  const inactive = props.disabled || props.held === true;
  return (
    <>
      {request.questions.map((question) => {
        const draft = drafts[question.id];
        const hint = question.multiSelect ? m(msg("Select all that apply")) : null;
        return (
          <View key={question.id} layout={{ gap: 8, paddingTop: 4 }}>
            <MessageMarkdown threadRef={props.threadRef} text={question.question} />
            {question.header.trim() && question.header.trim() !== question.question.trim() ? (
              <Text fontSize={14} fontWeight="medium" color={theme.secondary}>
                {question.header}
              </Text>
            ) : null}
            {hint ? (
              <Text fontSize={14} color={theme.secondary}>
                {hint}
              </Text>
            ) : null}
            <GroupedSection>
              {question.options.map((option, index) => {
                const value = option.value ?? option.label.trim();
                const selected = isPendingUserInputOptionSelected(question, draft, value);
                const description =
                  option.description !== option.label ? option.description : undefined;
                const title = [option.label, description].filter(Boolean).join(", ");
                const selection = selected
                  ? m(msg`${{ title }} (selected)`)
                  : m(msg`${{ title }} (not selected)`);
                return (
                  <View key={value}>
                    <View
                      layout={{
                        flexDirection: "row",
                        alignItems: "center",
                        minHeight: 56,
                        gap: 12,
                        paddingLeft: 16,
                        paddingRight: 16,
                        paddingTop: 12,
                        paddingBottom: 12,
                      }}
                      style={{ opacity: inactive ? 0.45 : 1 }}
                    >
                      <View layout={{ flex: 1, gap: 2 }}>
                        <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
                          {option.label}
                        </Text>
                        {description ? (
                          <Text
                            fontSize={14}
                            lineHeight={20}
                            color={theme.secondary}
                            numberOfLines={0}
                          >
                            {description}
                          </Text>
                        ) : null}
                      </View>
                      <View layout={{ width: 24, alignItems: "center" }}>
                        {selected ? (
                          <Icon name="checkmark" size={18} color={theme.primaryText} />
                        ) : question.id === props.numberedQuestionId && index < 9 ? (
                          <Text fontSize={14} color={theme.secondary}>
                            {String(index + 1)}
                          </Text>
                        ) : null}
                      </View>
                      {inactive ? null : (
                        <MenuOverlay
                          items={[]}
                          onSelect={NOOP_SELECT}
                          accessibilityTitle={hint ? [selection, hint].join(". ") : selection}
                          onPress={() =>
                            selectUserInputOption(props.threadRef, request, question, value)
                          }
                        />
                      )}
                    </View>
                    {option.preview ? (
                      <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
                        <MessageMarkdown threadRef={props.threadRef} text={option.preview} />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </GroupedSection>
            {question.allowCustomAnswer !== false ? (
              <TextInput
                multiline
                defaultValue={draft?.customAnswer ?? ""}
                placeholder={
                  question.options.length === 0
                    ? m(msg("Type your answer"))
                    : m(msg("Or type a custom answer"))
                }
                onBeforeTextChange={(edit) => (props.disabled ? edit.text : edit.proposedText)}
                onTextChanged={(change) => {
                  setUserInputCustomAnswer(props.threadRef, request, question, change.text);
                  props.onTyped?.(question.id, change.text);
                }}
                layout={{
                  minHeight: 48,
                  maxHeight: 140,
                  height: undefined,
                  paddingLeft: 14,
                  paddingRight: 14,
                  paddingTop: 12,
                  paddingBottom: 12,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.inputBackground,
                  cornerRadius: 16,
                  borderColor: theme.inputBorder,
                }}
              />
            ) : null}
          </View>
        );
      })}
    </>
  );
}
