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
import { MemoryKind, type MemoryRecord, type MemoryScope } from "@t3tools/contracts/memory";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { memoryEnvironment } from "../../state/memory";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const SCOPE_TYPES = ["project", "path", "global"] as const satisfies ReadonlyArray<
  MemoryScope["type"]
>;

/** Adds a memory, or edits `memory`. Without a project, a new memory applies to all of them. */
export function MemoryDialog({
  environmentId,
  projectId,
  memory,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly memory: MemoryRecord | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const save = useAtomCommand(memoryEnvironment.saveMemory, { reportFailure: false });
  const edit = useAtomCommand(memoryEnvironment.updateMemory, { reportFailure: false });
  const [draft, setDraft] = useState(() =>
    memory === null
      ? newMemoryDraft(projectId === null ? "global" : "project")
      : memoryDraftOf(memory),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const problem = attempted ? memoryDraftProblem(draft) : undefined;
  const problemOf = (field: keyof MemoryDraft) =>
    problem?.field === field ? m(memoryDraftProblemCopy(problem)) : undefined;
  const change = (patch: Partial<MemoryDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const submit = async () => {
    setAttempted(true);
    if (saving || memoryDraftProblem(draft) !== undefined) return;
    setSaving(true);
    setFailure(null);
    const result =
      memory === null
        ? await save({ environmentId, input: memorySaveInput(draft, projectId) })
        : await edit({ environmentId, input: memoryUpdateInput(draft, memory) });
    setSaving(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    const saved = result.value;
    if (saved.outcome === "rejected_secret") {
      setFailure(
        gt`This looks like it holds a password or key (${{ kind: saved.reason }}). Remove it, then save again.`,
      );
      return;
    }
    if (saved.outcome === "skipped_rolled_back") {
      setFailure(gt`This memory was not saved.`);
      return;
    }
    onClose();
    if (saved.outcome === "deduplicated") {
      toastManager.add({
        type: "info",
        title: gt`Already remembered`,
        description: gt`A memory that says the same was there, so T3 Code updated that one.`,
      });
      return;
    }
    toastManager.add({ type: "success", title: gt`Memory saved` });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{memory === null ? <T>Add a memory</T> : <T>Edit memory</T>}</DialogTitle>
          <DialogDescription>
            {projectId === null && memory === null ? (
              <T>
                Agents in every project on this environment will see it. Choose a project first to
                add a memory for that project only.
              </T>
            ) : (
              <T>
                Agents see the title and summary first, and read the details when they need them.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={<T context="kind of memory">Kind</T>}>
                <Select
                  value={draft.kind}
                  onValueChange={(kind) => {
                    if (kind !== null) change({ kind });
                  }}
                >
                  <SelectTrigger
                    className="w-full"
                    aria-label={gt({ context: "kind of memory" })`Kind`}
                  >
                    <SelectValue>{m(MEMORY_KIND_LABELS[draft.kind])}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {MemoryKind.literals.map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {m(MEMORY_KIND_LABELS[kind])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              {memory === null && projectId !== null ? (
                <Field label={<T>Applies to</T>}>
                  <Select
                    value={draft.scopeType}
                    onValueChange={(scopeType) => {
                      if (scopeType !== null) change({ scopeType });
                    }}
                  >
                    <SelectTrigger className="w-full" aria-label={gt`Applies to`}>
                      <SelectValue>{m(MEMORY_SCOPE_LABELS[draft.scopeType])}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {SCOPE_TYPES.map((scopeType) => (
                        <SelectItem key={scopeType} value={scopeType}>
                          {m(MEMORY_SCOPE_LABELS[scopeType])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              ) : null}
            </div>
            {memory === null && draft.scopeType === "path" ? (
              <Field label={<T>Folder</T>} problem={problemOf("pathPrefix")}>
                <Input
                  dir="ltr"
                  value={draft.pathPrefix}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="apps/web"
                  aria-invalid={problem?.field === "pathPrefix"}
                  onChange={(event) => change({ pathPrefix: event.target.value })}
                />
              </Field>
            ) : null}
            <Field label={<T>Title</T>} problem={problemOf("title")}>
              <Input
                value={draft.title}
                autoComplete="off"
                aria-invalid={problem?.field === "title"}
                onChange={(event) => change({ title: event.target.value })}
              />
            </Field>
            <Field label={<T>Summary</T>} problem={problemOf("summary")}>
              <Textarea
                rows={2}
                value={draft.summary}
                aria-invalid={problem?.field === "summary"}
                onChange={(event) => change({ summary: event.target.value })}
              />
            </Field>
            <Field label={<T>Details (optional)</T>} problem={problemOf("body")}>
              <Textarea
                rows={4}
                value={draft.body}
                aria-invalid={problem?.field === "body"}
                onChange={(event) => change({ body: event.target.value })}
              />
            </Field>
            <Field
              label={<T>Code names (optional)</T>}
              hint={<T>Functions or files it is about, separated by commas.</T>}
              problem={problemOf("symbols")}
            >
              <Input
                dir="ltr"
                value={draft.symbols}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={problem?.field === "symbols"}
                onChange={(event) => change({ symbols: event.target.value })}
              />
            </Field>
            <Field
              label={<T>Search words (optional)</T>}
              hint={<T>Other words that should bring it up, separated by commas.</T>}
              problem={problemOf("cues")}
            >
              <Input
                value={draft.cues}
                autoComplete="off"
                aria-invalid={problem?.field === "cues"}
                onChange={(event) => change({ cues: event.target.value })}
              />
            </Field>
            <label className="flex items-start justify-between gap-6 text-sm">
              <span className="grid gap-0.5">
                <span className="font-medium">
                  <T context="verb, keep a memory at the top">Pin</T>
                </span>
                <span className="text-xs text-muted-foreground">
                  <T>Agents get pinned memories at the start of every thread.</T>
                </span>
              </span>
              <Switch checked={draft.pinned} onCheckedChange={(pinned) => change({ pinned })} />
            </label>
            {failure !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {failure}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={saving} aria-busy={saving}>
            {memory === null ? <T>Add memory</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Field({
  label,
  hint,
  problem,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly problem?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5 text-sm">
      <label className="grid gap-1.5">
        <span className="font-medium">{label}</span>
        {children}
      </label>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
      {problem === undefined ? null : (
        <span role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </span>
      )}
    </div>
  );
}
