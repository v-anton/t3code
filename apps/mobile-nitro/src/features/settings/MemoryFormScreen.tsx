import {
  MEMORY_KIND_LABELS,
  MEMORY_SCOPE_LABELS,
  memoryDraftProblemCopy,
} from "@t3tools/client-runtime/memory-copy";
import {
  memoryDraftOf,
  memoryDraftProblem,
  memorySaveInput,
  memoryUpdateInput,
  newMemoryDraft,
  type MemoryDraft,
} from "@t3tools/client-runtime/memory-form";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { MemoryKind, type MemoryScope } from "@t3tools/contracts/memory";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { reportFailure } from "../../lib/failures.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { memoryEnvironment } from "../../state/memory.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { FieldRow, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";

const SCOPE_TYPES: ReadonlyArray<MemoryScope["type"]> = ["project", "path", "global"];

type TextField = "pathPrefix" | "title" | "summary" | "body" | "symbols" | "cues";

/** Adds a memory, or edits one. Without a project, a new memory applies to all of them. */
export function MemoryFormScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId, projectId, memory } = useRoute().params as SettingsRoutes["MemoryForm"];
  const [draft, setDraft] = useState(() =>
    memory === null
      ? newMemoryDraft(projectId === null ? "global" : "project")
      : memoryDraftOf(memory),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  const problem = attempted ? memoryDraftProblem(draft) : undefined;
  const change = (patch: Partial<MemoryDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const submit = async () => {
    dismissKeyboard();
    if (saving) return;
    setAttempted(true);
    const found = memoryDraftProblem(draft);
    if (found !== undefined) {
      setScrollTo({ key: found.field });
      return;
    }
    setSaving(true);
    const options = { reportFailure: false };
    const result =
      memory === null
        ? await runAtomCommand(
            appAtomRegistry,
            memoryEnvironment.saveMemory,
            { environmentId, input: memorySaveInput(draft, projectId) },
            options,
          )
        : await runAtomCommand(
            appAtomRegistry,
            memoryEnvironment.updateMemory,
            { environmentId, input: memoryUpdateInput(draft, memory) },
            options,
          );
    setSaving(false);
    const notSaved = m(msg("This memory was not saved."));
    if (result._tag === "Failure") {
      reportFailure(notSaved, result);
      return;
    }
    const saved = result.value;
    if (saved.outcome === "rejected_secret") {
      alert(
        notSaved,
        m(
          msg`This looks like it holds a password or key (${{ kind: saved.reason }}). Remove it, then save again.`,
        ),
      );
      return;
    }
    if (saved.outcome === "skipped_rolled_back") {
      alert(notSaved, "");
      return;
    }
    // The user can close the sheet while it saves.
    if (navigation.isFocused()) navigation.goBack();
    if (saved.outcome === "deduplicated") {
      alert(
        m(msg("Already remembered")),
        m(msg("A memory that says the same was there, so T3 Code updated that one.")),
      );
    }
  };

  const textField = (
    field: TextField,
    title: string,
    options: {
      readonly multiline?: boolean;
      readonly verbatim?: boolean;
      readonly placeholder?: string;
      readonly footer?: string;
    } = {},
  ) => {
    const { footer, ...input } = options;
    return (
      <GroupedSection
        key={field}
        title={title}
        problem={problem?.field === field ? m(memoryDraftProblemCopy(problem)) : undefined}
        {...(footer === undefined ? {} : { footer })}
      >
        <FieldRow
          defaultValue={draft[field]}
          disabled={saving}
          onChange={(value) => change({ [field]: value })}
          {...input}
        />
      </GroupedSection>
    );
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: memory === null ? m(msg("Add a memory")) : m(msg("Edit memory")) }}
        confirm={{
          label: memory === null ? m(msg("Add memory")) : m(msg("Save")),
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => void submit(),
        }}
      />
      <SettingsPage lazy scrollTo={scrollTo}>
        <GroupedSection
          key="about"
          separated
          footer={
            projectId === null && memory === null
              ? m(
                  msg(
                    "Agents in every project on this environment will see it. Choose a project first to add a memory for that project only.",
                  ),
                )
              : m(
                  msg(
                    "Agents see the title and summary first, and read the details when they need them.",
                  ),
                )
          }
        >
          <ValueRow
            label={m(msg({ context: "kind of memory" })`Kind`)}
            value={m(MEMORY_KIND_LABELS[draft.kind])}
            chevron="down"
            disabled={saving}
            menu={
              <MenuOverlay
                items={MemoryKind.literals.map((kind) => ({
                  id: kind,
                  title: m(MEMORY_KIND_LABELS[kind]),
                  group: "kind",
                  on: kind === draft.kind,
                }))}
                onSelect={(id) => {
                  const kind = MemoryKind.literals.find((candidate) => candidate === id);
                  if (kind !== undefined) change({ kind });
                }}
              />
            }
          />
          {memory === null && projectId !== null ? (
            <ValueRow
              label={m(msg("Applies to"))}
              value={m(MEMORY_SCOPE_LABELS[draft.scopeType])}
              chevron="down"
              disabled={saving}
              menu={
                <MenuOverlay
                  items={SCOPE_TYPES.map((scopeType) => ({
                    id: scopeType,
                    title: m(MEMORY_SCOPE_LABELS[scopeType]),
                    group: "scope",
                    on: scopeType === draft.scopeType,
                  }))}
                  onSelect={(id) => {
                    const scopeType = SCOPE_TYPES.find((candidate) => candidate === id);
                    if (scopeType !== undefined) change({ scopeType });
                  }}
                />
              }
            />
          ) : null}
        </GroupedSection>
        {memory === null && draft.scopeType === "path"
          ? textField("pathPrefix", m(msg("Folder")), { verbatim: true, placeholder: "apps/web" })
          : null}
        {textField("title", m(msg("Title")))}
        {textField("summary", m(msg("Summary")), { multiline: true })}
        {textField("body", m(msg("Details (optional)")), { multiline: true })}
        {textField("symbols", m(msg("Code names (optional)")), {
          verbatim: true,
          footer: m(msg("Functions or files it is about, separated by commas.")),
        })}
        {textField("cues", m(msg("Search words (optional)")), {
          footer: m(msg("Other words that should bring it up, separated by commas.")),
        })}
        <GroupedSection key="pinned">
          <ToggleRow
            title={m(msg({ context: "verb, keep a memory at the top" })`Pin`)}
            description={m(msg("Agents get pinned memories at the start of every thread."))}
            value={draft.pinned}
            disabled={saving}
            onChange={(pinned) => change({ pinned })}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
