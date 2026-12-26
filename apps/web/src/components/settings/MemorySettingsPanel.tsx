import { useAtomValue } from "@effect/atom-react";
import {
  isMemoryEnabledForProject,
  searchLoadedMemories,
  sortMemoriesForManager,
} from "@t3tools/client-runtime/state/memory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  MemoryListRpcResult,
  MemoryNativeSource,
  MemoryRecord,
} from "@t3tools/contracts/memory";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  BrainIcon,
  DownloadIcon,
  ImportIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react";
import { useState } from "react";

import type { EnvironmentPresentation } from "../../state/environments";
import { memoryEnvironment } from "../../state/memory";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { PageEmptyState } from "../PageEmptyState";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { MemoryDialog } from "./MemoryDialog";
import { MemoryFilters, type MemoryListFilter, type MemoryListFilterPatch } from "./MemoryFilters";
import { MemoryRow, UnlistedMemoryRow, type MemoryActions } from "./MemoryRow";
import { reportMemoryFailure } from "./reportMemoryFailure";
import { SettingsLoadingNotice, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { SettingsGroup } from "./SettingsGroup";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

/** The most memories the server lists or marks at once. */
const LIST_LIMIT = 500;
const SEARCH_LIMIT = 20;
const SEARCH_MAX_CHARS = 400;
const SEARCH_DEBOUNCE_MS = 150;
const ROWS_STEP = 50;

export function MemorySettingsPanel() {
  const section = useSearchableSetting()("memory-manager");
  const { scope, environment, configPending } = useSettingsScope();
  const ready = environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const projectId =
    scope.members.find((member) => member.environmentId === environment?.environmentId)?.id ?? null;
  return (
    <SettingsPageContainer>
      {scope.kind !== "unavailable" && ready ? (
        <MemoryManager
          key={`${environment.environmentId}:${projectId ?? ""}`}
          environment={environment}
          projectId={projectId}
        />
      ) : (
        <SettingsSection {...section}>
          <div className="px-4 py-3 text-sm text-muted-foreground">
            {scope.kind === "unavailable" ? (
              scope.message
            ) : configPending ? (
              <SettingsLoadingNotice />
            ) : (
              <T>Connect an environment to see what its agents remember.</T>
            )}
          </div>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function MemoryManager({
  environment,
  projectId,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const section = useSearchableSetting()("memory-manager");
  const { environmentId } = environment;
  const target = projectId === null ? {} : { projectId };
  const canOperate = useAtomValue(memoryEnvironment.saveMemory.permissionAtom(environmentId));
  const [dialog, setDialog] = useState<{ readonly memory: MemoryRecord | null } | null>(null);
  const [filter, setFilter] = useState<MemoryListFilter>({});
  const [query, setQuery] = useState("");
  const [rowLimit, setRowLimit] = useState(ROWS_STEP);
  const changeFilter = (patch: MemoryListFilterPatch) => {
    const { scopeType, kind, pinnedOnly, unreviewedOnly } = { ...filter, ...patch };
    setRowLimit(ROWS_STEP);
    setFilter({
      ...(scopeType === undefined ? {} : { scopeType }),
      ...(kind === undefined ? {} : { kind }),
      ...(pinnedOnly === true ? { pinnedOnly } : {}),
      ...(unreviewedOnly === true ? { unreviewedOnly } : {}),
    });
  };

  const list = useEnvironmentQuery(
    memoryEnvironment.listMemories({
      environmentId,
      input: { ...target, ...filter, status: "active", limit: LIST_LIMIT },
    }),
  );
  // The rows stay while another filter loads, so the page does not flash.
  const [lastList, setLastList] = useState<MemoryListRpcResult | null>(null);
  if (list.data !== null && list.data !== lastList) setLastList(list.data);
  const loaded = list.data ?? lastList;
  const memories = loaded?.memories ?? [];
  const truncated = memories.length >= LIST_LIMIT;

  const text = query.trim().slice(0, SEARCH_MAX_CHARS).trim();
  const searchedText = useDebouncedValue(text, SEARCH_DEBOUNCE_MS);
  const search = useEnvironmentQuery(
    text === "" || searchedText === ""
      ? null
      : memoryEnvironment.searchMemories({
          environmentId,
          input: {
            ...target,
            query: searchedText,
            ...(filter.kind === undefined ? {} : { kind: filter.kind }),
            limit: SEARCH_LIMIT,
          },
        }),
  );
  const hits = text === searchedText ? (search.data?.hits ?? []) : [];
  const sorted = sortMemoriesForManager(memories);
  const matches = text === "" ? sorted : searchLoadedMemories(sorted, hits, text);
  const listedIds = new Set(memories.map(({ id }) => id));
  const unlistedIds = truncated
    ? hits.flatMap(({ card }) => (listedIds.has(card.id) ? [] : card.id))
    : [];
  const searching = text !== searchedText || search.isPending;
  const filtered = text !== "" || Object.keys(filter).length > 0;
  const empty = loaded !== null && matches.length === 0 && unlistedIds.length === 0;
  const commands = useMemoryCommands(environmentId);
  const rowProps = {
    environmentId,
    canOperate,
    showProject: projectId === null,
    actions: { ...commands, edit: (memory: MemoryRecord) => setDialog({ memory }) },
  };

  return (
    <>
      <MemoryOffNotice environment={environment} projectId={projectId} />
      {(loaded?.unreviewedCount ?? 0) > 0 ? (
        <ReviewBanner
          environmentId={environmentId}
          projectId={projectId}
          count={loaded?.unreviewedCount ?? 0}
          canOperate={canOperate}
          showsNewOnly={filter.unreviewedOnly === true}
          onShowNewOnly={(unreviewedOnly) => changeFilter({ unreviewedOnly })}
        />
      ) : null}
      <SettingsSection
        {...section}
        variant="plain"
        description={gt`What agents remember between threads. Every agent you use shares it.`}
        headerAction={
          <div className="flex items-center gap-1">
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={!canOperate}
              onClick={() => setDialog({ memory: null })}
            >
              <PlusIcon aria-hidden />
              <T>Add memory</T>
            </Button>
            <MemoryTransferMenu
              environmentId={environmentId}
              projectId={projectId}
              canOperate={canOperate}
            />
          </div>
        }
      >
        <div className="space-y-3">
          <MemoryFilters
            query={query}
            filter={filter}
            onQueryChange={(next) => {
              setQuery(next);
              setRowLimit(ROWS_STEP);
            }}
            onFilterChange={changeFilter}
          />
          {list.error !== null ? (
            <Alert variant="error" role="status">
              <AlertDescription>{list.error}</AlertDescription>
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={list.isPending}
                  onClick={list.refresh}
                >
                  <T>Try again</T>
                </Button>
              </AlertAction>
            </Alert>
          ) : loaded === null ? (
            <div className="px-4 py-3">
              <SettingsLoadingNotice />
            </div>
          ) : null}
          {empty && filtered ? (
            <div role="status">
              {searching || list.isPending ? (
                <div className="px-4 py-3">
                  <SettingsLoadingNotice />
                </div>
              ) : (
                <PageEmptyState
                  className="py-12"
                  icon={<SearchIcon />}
                  title={<T>No matching memories</T>}
                  description={<T>Try other words or fewer filters.</T>}
                />
              )}
            </div>
          ) : empty ? (
            <PageEmptyState
              className="py-12"
              icon={<BrainIcon />}
              title={<T>Nothing remembered yet</T>}
              description={
                <T>
                  Agents save preferences, decisions and project facts here as they work. You can
                  also add your own, or import what Claude or Codex already knows.
                </T>
              }
            />
          ) : loaded !== null ? (
            <SettingsGroup aria-busy={list.isPending}>
              {matches.slice(0, rowLimit).map((memory) => (
                <MemoryRow key={memory.id} memory={memory} {...rowProps} />
              ))}
              {unlistedIds.map((id) => (
                <UnlistedMemoryRow key={id} id={id} filter={filter} {...rowProps} />
              ))}
            </SettingsGroup>
          ) : null}
          {matches.length > rowLimit ? (
            <div className="flex justify-center">
              <Button size="sm" variant="outline" onClick={() => setRowLimit(rowLimit + ROWS_STEP)}>
                <T>Show more</T>
              </Button>
            </div>
          ) : truncated && text === "" ? (
            <p className="text-center text-xs text-muted-foreground">
              {gt`These are the ${{ count: LIST_LIMIT }} newest. Search or choose a project to find the rest.`}
            </p>
          ) : null}
        </div>
      </SettingsSection>
      {dialog === null ? null : (
        <MemoryDialog
          key={dialog.memory?.id ?? "new"}
          environmentId={environmentId}
          projectId={projectId}
          memory={dialog.memory}
          // A save that finishes after this dialog was replaced leaves the new one open.
          onClose={() => setDialog((current) => (current === dialog ? null : current))}
        />
      )}
    </>
  );
}

function useMemoryCommands(environmentId: EnvironmentId): Omit<MemoryActions, "edit"> {
  const gt = useGT();
  const update = useAtomCommand(memoryEnvironment.updateMemory, { reportFailure: false });
  const markReviewed = useAtomCommand(memoryEnvironment.markMemoriesReviewed, {
    reportFailure: false,
  });
  const retract = useAtomCommand(memoryEnvironment.retractMemory, { reportFailure: false });
  return {
    togglePin: async ({ id, title, pinned }) =>
      reportMemoryFailure(
        await update({ environmentId, input: { id, pinned: !pinned } }),
        pinned ? gt`Could not unpin "${{ title }}"` : gt`Could not pin "${{ title }}"`,
      ),
    markReviewed: async ({ id, title }) =>
      reportMemoryFailure(
        await markReviewed({ environmentId, input: { ids: [id] } }),
        gt`Could not mark "${{ title }}" reviewed`,
      ),
    forget: async ({ id, title }) =>
      reportMemoryFailure(
        await retract({ environmentId, input: { id } }),
        gt`Could not forget "${{ title }}"`,
      ),
  };
}

/** Memories stay readable while memory is off, so the page says that agents don't use them. */
function MemoryOffNotice({
  environment,
  projectId,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectId: ProjectId | null;
}) {
  if (isMemoryEnabledForProject(environment.serverConfig, projectId)) return null;
  return (
    <Alert>
      <BrainIcon aria-hidden />
      <AlertTitle>
        {projectId === null ? (
          <T>
            Memory is off on <Var>{environment.label}</Var>
          </T>
        ) : (
          <T>Memory is off for this project</T>
        )}
      </AlertTitle>
      <AlertDescription>
        <T>Agents don't read or save memories here. You can still edit and forget them.</T>
      </AlertDescription>
      <AlertAction>
        <Button
          size="xs"
          variant="outline"
          render={<Link to="/settings/labs" hash="universal-memory-beta" />}
        >
          <T>Open Labs</T>
        </Button>
      </AlertAction>
    </Alert>
  );
}

function ReviewBanner({
  environmentId,
  projectId,
  count,
  canOperate,
  showsNewOnly,
  onShowNewOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly count: number;
  readonly canOperate: boolean;
  readonly showsNewOnly: boolean;
  readonly onShowNewOnly: (newOnly: boolean) => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const markReviewed = useAtomCommand(memoryEnvironment.markMemoriesReviewed, {
    reportFailure: false,
  });
  const { data } = useEnvironmentQuery(
    memoryEnvironment.listMemories({
      environmentId,
      input: {
        ...(projectId === null ? {} : { projectId }),
        status: "active",
        unreviewedOnly: true,
        limit: LIST_LIMIT,
      },
    }),
  );
  const markAll = async () => {
    if (data === null) return;
    setBusy(true);
    const result = await markReviewed({
      environmentId,
      input: { ids: data.memories.map(({ id }) => id) },
    });
    setBusy(false);
    if (result._tag === "Success") onShowNewOnly(false);
    else await reportMemoryFailure(result, gt`Could not mark the memories reviewed`);
  };
  return (
    <Alert variant="info">
      <BrainIcon aria-hidden />
      <AlertTitle>
        {gt`${plural(
          { count },
          {
            one: part`${{ count }} new memory`,
            other: part`${{ count }} new memories`,
          },
        )}`}
      </AlertTitle>
      <AlertDescription>
        <T>Agents saved these. Fix or forget any that are wrong, then mark the rest reviewed.</T>
      </AlertDescription>
      <AlertAction>
        <Button size="xs" variant="ghost" onClick={() => onShowNewOnly(!showsNewOnly)}>
          {showsNewOnly ? <T>Show all</T> : <T>Show new</T>}
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate || busy || data === null}
          onClick={() => void markAll()}
        >
          <T>Mark all reviewed</T>
        </Button>
      </AlertAction>
    </Alert>
  );
}

function MemoryTransferMenu({
  environmentId,
  projectId,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const exportMarkdown = useAtomCommand(memoryEnvironment.exportMemoryMarkdown, {
    reportFailure: false,
  });
  const importNative = useAtomCommand(memoryEnvironment.importNativeMemories, {
    reportFailure: false,
  });
  const target = projectId === null ? {} : { projectId };
  const runExport = async () => {
    setBusy(true);
    const result = await exportMarkdown({ environmentId, input: target });
    setBusy(false);
    if (result._tag === "Failure") {
      await reportMemoryFailure(result, gt`Could not export the memories`);
      return;
    }
    const { count, path } = result.value;
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count },
        {
          one: part`Exported ${{ count }} memory`,
          other: part`Exported ${{ count }} memories`,
        },
      )}`,
      description: <span dir="ltr">{path}</span>,
    });
  };
  const runImport = async (source: MemoryNativeSource) => {
    setBusy(true);
    const result = await importNative({ environmentId, input: { ...target, source } });
    setBusy(false);
    if (result._tag === "Failure") {
      await reportMemoryFailure(result, gt`Could not import the memories`);
      return;
    }
    const { imported: count, deduplicated: known, skipped } = result.value;
    toastManager.add({
      type: count > 0 ? "success" : "info",
      title: gt`${plural(
        { count },
        {
          one: part`Imported ${{ count }} memory`,
          other: part`Imported ${{ count }} memories`,
        },
      )}`,
      description: gt`Already known: ${{ known }}. Skipped: ${{ skipped }}.`,
    });
  };
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={!canOperate || busy}
            aria-busy={busy}
            aria-label={gt`Import or export memories`}
          />
        }
      >
        <MoreHorizontalIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => void runExport()}>
          <DownloadIcon />
          <T>Export as Markdown</T>
        </MenuItem>
        <MenuSeparator />
        <MenuItem disabled={projectId === null} onClick={() => void runImport("claude")}>
          <ImportIcon />
          {projectId === null ? (
            <T>Import from Claude (choose a project first)</T>
          ) : (
            <T>Import from Claude</T>
          )}
        </MenuItem>
        <MenuItem onClick={() => void runImport("codex")}>
          <ImportIcon />
          <T>Import from Codex</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
