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
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { MemoryKind, type MemoryRecord } from "@t3tools/contracts/memory";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { memoryEnvironment } from "../../state/memory";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { reportMemoryFailure } from "./reportMemoryFailure";

const SCOPE_TYPES = ["project", "path", "global"] as const;

export interface MemoryForm {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  /** Null to add one. */
  readonly memory: MemoryRecord | null;
}

/** Adds a memory, or edits one. Without a project, a new memory applies to all of them. */
export function MemorySheet({
  form: { environmentId, projectId, memory },
  onClose,
}: {
  readonly form: MemoryForm;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(memoryEnvironment.saveMemory, { reportFailure: false });
  const edit = useAtomCommand(memoryEnvironment.updateMemory, { reportFailure: false });
  const [draft, setDraft] = useState(() =>
    memory === null
      ? newMemoryDraft(projectId === null ? "global" : "project")
      : memoryDraftOf(memory),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [finished, setFinished] = useState<"saved" | "deduplicated" | null>(null);
  const problem = attempted ? memoryDraftProblem(draft) : undefined;
  const problemOf = (field: keyof MemoryDraft) =>
    problem?.field === field ? m(memoryDraftProblemCopy(problem)) : undefined;
  const change = (patch: Partial<MemoryDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const submit = async () => {
    setAttempted(true);
    Keyboard.dismiss();
    if (saving || finished !== null || memoryDraftProblem(draft) !== undefined) return;
    setSaving(true);
    const result =
      memory === null
        ? await save({ environmentId, input: memorySaveInput(draft, projectId) })
        : await edit({ environmentId, input: memoryUpdateInput(draft, memory) });
    setSaving(false);
    if (result._tag === "Failure") {
      await reportMemoryFailure(result, gt`This memory was not saved.`);
      return;
    }
    const saved = result.value;
    if (saved.outcome === "rejected_secret") {
      Dialog.alert(
        gt`This memory was not saved.`,
        gt`This looks like it holds a password or key (${{ kind: saved.reason }}). Remove it, then save again.`,
      );
    } else if (saved.outcome === "skipped_rolled_back") {
      Dialog.alert(gt`This memory was not saved.`);
    } else {
      setFinished(saved.outcome === "deduplicated" ? "deduplicated" : "saved");
    }
  };
  const closed = () => {
    onClose();
    if (finished === "deduplicated") {
      Dialog.alert(
        gt`Already remembered`,
        gt`A memory that says the same was there, so T3 Code updated that one.`,
      );
    }
  };
  const textField = (
    field: "pathPrefix" | "title" | "summary" | "body" | "symbols" | "cues",
    label: string,
    options: {
      readonly multiline?: boolean;
      readonly verbatim?: boolean;
      readonly placeholder?: string;
      readonly footer?: string;
    } = {},
  ) => (
    <ListSection title={label} footer={options.footer} problem={problemOf(field)}>
      <ListInputRow
        accessibilityLabel={label}
        value={draft[field]}
        multiline={options.multiline}
        placeholder={options.placeholder}
        {...(options.verbatim ? { keyboard: "verbatim" as const } : {})}
        disabled={saving}
        onChangeText={(value) => change({ [field]: value })}
      />
    </ListSection>
  );

  return (
    <Sheet
      title={memory === null ? gt`Add a memory` : gt`Edit memory`}
      fullHeight
      open={finished === null}
      dismissDisabled={saving}
      confirm={{
        label: memory === null ? gt`Add memory` : gt`Save`,
        loading: saving,
        onPress: () => void submit(),
      }}
      onClose={closed}
    >
      <SheetFormScrollView>
        <ListSection
          separated
          footer={
            projectId === null && memory === null
              ? gt`Agents in every project on this environment will see it. Choose a project first to add a memory for that project only.`
              : gt`Agents see the title and summary first, and read the details when they need them.`
          }
        >
          <SettingsSelectRow
            label={gt({ context: "kind of memory" })`Kind`}
            value={m(MEMORY_KIND_LABELS[draft.kind])}
            actions={MemoryKind.literals.map((kind) => ({
              id: kind,
              title: m(MEMORY_KIND_LABELS[kind]),
              state: kind === draft.kind ? ("on" as const) : undefined,
            }))}
            onSelect={(id) => {
              const kind = MemoryKind.literals.find((candidate) => candidate === id);
              if (kind !== undefined) change({ kind });
            }}
          />
          {memory === null && projectId !== null ? (
            <SettingsSelectRow
              label={gt`Applies to`}
              value={m(MEMORY_SCOPE_LABELS[draft.scopeType])}
              actions={SCOPE_TYPES.map((scopeType) => ({
                id: scopeType,
                title: m(MEMORY_SCOPE_LABELS[scopeType]),
                state: scopeType === draft.scopeType ? ("on" as const) : undefined,
              }))}
              onSelect={(id) => {
                const scopeType = SCOPE_TYPES.find((candidate) => candidate === id);
                if (scopeType !== undefined) change({ scopeType });
              }}
            />
          ) : null}
        </ListSection>
        {memory === null && draft.scopeType === "path"
          ? textField("pathPrefix", gt`Folder`, { verbatim: true, placeholder: "apps/web" })
          : null}
        {textField("title", gt`Title`)}
        {textField("summary", gt`Summary`, { multiline: true })}
        {textField("body", gt`Details (optional)`, { multiline: true })}
        {textField("symbols", gt`Code names (optional)`, {
          verbatim: true,
          footer: gt`Functions or files it is about, separated by commas.`,
        })}
        {textField("cues", gt`Search words (optional)`, {
          footer: gt`Other words that should bring it up, separated by commas.`,
        })}
        <ListSection>
          <ListToggleRow
            label={gt({ context: "verb, keep a memory at the top" })`Pin`}
            description={gt`Agents get pinned memories at the start of every thread.`}
            value={draft.pinned}
            disabled={saving}
            onValueChange={(pinned) => change({ pinned })}
          />
        </ListSection>
      </SheetFormScrollView>
    </Sheet>
  );
}
