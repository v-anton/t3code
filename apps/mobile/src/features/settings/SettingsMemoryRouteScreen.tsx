import { useAtomValue } from "@effect/atom-react";
import { MEMORY_KIND_LABELS, MEMORY_SCOPE_LABELS } from "@t3tools/client-runtime/memory-copy";
import {
  filterMemories,
  isMemoryEnabledForProject,
  MEMORY_LIST_LIMIT,
  MEMORY_SEARCH_LIMIT,
  memoryManagerRows,
  memoryManagerTargets,
  memorySearchText,
  type MemoryFilter,
} from "@t3tools/client-runtime/state/memory";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, MemoryId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MemoryKind,
  type MemoryListRpcResult,
  type MemoryNativeSource,
  type MemoryRecord,
} from "@t3tools/contracts/memory";
import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { memoryEnvironment } from "../../state/memory";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { MemorySheet, type MemoryForm } from "./MemorySheet";
import { reportMemoryFailure } from "./reportMemoryFailure";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { pushSettingsPage } from "./settings-navigation";

const SEARCH_DEBOUNCE_MS = 150;
const ROWS_STEP = 50;
const ANY = "any";
const SCOPE_TYPES = ["project", "path", "global"] as const;

type MemoryListFilter = Pick<MemoryFilter, "scopeType" | "kind" | "pinnedOnly" | "unreviewedOnly">;

export function SettingsMemoryRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, projectGroups, selectedProjectKey, scopeConfigPending } =
    useSettingsEnvironmentFilter();
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const targets = memoryManagerTargets(
    selectedTargets,
    selectedProjectKey === null ? null : (project?.members.map((member) => member.project) ?? []),
  );
  const operable = useEnvironmentsWithScope(selectedTargets, AuthOrchestrationOperateScope);
  const addTargets = targets.filter(({ environment }) => operable.has(environment.environmentId));
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<MemoryListFilter>({});
  const [form, setForm] = useState<MemoryForm | null>(null);
  const addMemory = () => {
    const [first, ...others] = addTargets;
    if (first === undefined) return;
    const add = ({ environment, projectId }: typeof first) =>
      setForm({ environmentId: environment.environmentId, projectId, memory: null });
    if (others.length === 0) {
      add(first);
      return;
    }
    void Dialog.choose(
      gt`Add a memory`,
      addTargets.map((target) => ({
        text: target.environment.label,
        onPress: () => add(target),
      })),
    );
  };
  return (
    <SettingsScreen
      title={gt({ context: "what agents remember" })`Memory`}
      actions={[
        {
          accessibilityLabel: gt`Add memory`,
          icon: "plus",
          disabled: addTargets.length === 0,
          onPress: addMemory,
        },
      ]}
      menus={[environmentMenu]}
      search={{ value: query, onChangeText: setQuery, placeholder: gt`Search memories` }}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {targets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {scopeConfigPending
              ? gt`Loading…`
              : selectedProjectKey === null
                ? gt`Connect an environment to see what its agents remember.`
                : gt`Select a project with a checkout on a connected environment.`}
          </Text>
        ) : (
          <>
            <MemoryFilters filter={filter} onChange={setFilter} />
            {targets.map(({ environment, projectId }) => (
              <EnvironmentMemories
                key={`${environment.environmentId}:${projectId}`}
                environment={environment}
                projectId={projectId}
                query={query}
                filter={filter}
                onFilterChange={setFilter}
                onEdit={(memory) =>
                  setForm({ environmentId: environment.environmentId, projectId, memory })
                }
              />
            ))}
          </>
        )}
      </ScrollView>
      {form === null ? null : (
        <MemorySheet
          key={form.memory?.id ?? "new"}
          form={form}
          onClose={() => setForm((current) => (current === form ? null : current))}
        />
      )}
    </SettingsScreen>
  );
}

function MemoryFilters({
  filter,
  onChange,
}: {
  readonly filter: MemoryListFilter;
  readonly onChange: (filter: MemoryListFilter) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scopeType, kind, pinnedOnly, unreviewedOnly } = filter;
  const anywhere = gt({ context: "filter, wherever a memory applies" })`Anywhere`;
  const everyKind = gt`Every kind`;
  return (
    <View className="flex-row flex-wrap items-center gap-2">
      <ListFilterMenu
        label={scopeType === undefined ? anywhere : m(MEMORY_SCOPE_LABELS[scopeType])}
        accessibilityLabel={gt`Applies to`}
        active={scopeType !== undefined}
        actions={[
          { id: ANY, title: anywhere, state: scopeType === undefined ? "on" : undefined },
          ...SCOPE_TYPES.map((id) => ({
            id,
            title: m(MEMORY_SCOPE_LABELS[id]),
            state: id === scopeType ? ("on" as const) : undefined,
          })),
        ]}
        onSelect={(id) => {
          const next = SCOPE_TYPES.find((candidate) => candidate === id);
          const { scopeType: _scopeType, ...rest } = filter;
          onChange(next === undefined ? rest : { ...rest, scopeType: next });
        }}
      />
      <ListFilterMenu
        label={kind === undefined ? everyKind : m(MEMORY_KIND_LABELS[kind])}
        accessibilityLabel={gt({ context: "kind of memory" })`Kind`}
        active={kind !== undefined}
        actions={[
          { id: ANY, title: everyKind, state: kind === undefined ? "on" : undefined },
          ...MemoryKind.literals.map((id) => ({
            id,
            title: m(MEMORY_KIND_LABELS[id]),
            state: id === kind ? ("on" as const) : undefined,
          })),
        ]}
        onSelect={(id) => {
          const next = MemoryKind.literals.find((candidate) => candidate === id);
          const { kind: _kind, ...rest } = filter;
          onChange(next === undefined ? rest : { ...rest, kind: next });
        }}
      />
      <Chip
        label={gt({ context: "filter, only pinned memories" })`Pinned`}
        selected={pinnedOnly === true}
        onPress={() => {
          const { pinnedOnly: on, ...rest } = filter;
          onChange(on ? rest : { ...rest, pinnedOnly: true });
        }}
      />
      <Chip
        label={gt({ context: "filter, only memories nobody has reviewed yet" })`New`}
        selected={unreviewedOnly === true}
        onPress={() => onChange(withNewOnly(filter, !unreviewedOnly))}
      />
    </View>
  );
}

function withNewOnly(filter: MemoryListFilter, newOnly: boolean): MemoryListFilter {
  const { unreviewedOnly: _unreviewedOnly, ...rest } = filter;
  return newOnly ? { ...rest, unreviewedOnly: true } : rest;
}

function EnvironmentMemories({
  environment,
  projectId,
  query,
  filter,
  onFilterChange,
  onEdit,
}: {
  readonly environment: SettingsTarget;
  readonly projectId: ProjectId | null;
  readonly query: string;
  readonly filter: MemoryListFilter;
  readonly onFilterChange: (filter: MemoryListFilter) => void;
  readonly onEdit: (memory: MemoryRecord) => void;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const target = projectId === null ? {} : { projectId };
  const canOperate = useAtomValue(memoryEnvironment.saveMemory.permissionAtom(environmentId));
  const list = useEnvironmentQuery(
    memoryEnvironment.listMemories({
      environmentId,
      input: { ...target, ...filter, status: "active", limit: MEMORY_LIST_LIMIT },
    }),
  );
  // The rows stay while another filter loads, so the page does not flash.
  const [lastList, setLastList] = useState<MemoryListRpcResult | null>(null);
  if (list.data !== null && list.data !== lastList) setLastList(list.data);
  const loaded = list.data ?? lastList;

  const text = memorySearchText(query);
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
            limit: MEMORY_SEARCH_LIMIT,
          },
        }),
  );
  const { matches, unlistedIds, truncated } = memoryManagerRows(
    loaded?.memories ?? [],
    text === searchedText ? (search.data?.hits ?? []) : [],
    text,
  );
  // Another search or filter starts from the first rows again.
  const viewKey = JSON.stringify([text, filter]);
  const [rows, setRows] = useState({ viewKey, limit: ROWS_STEP });
  const rowLimit = rows.viewKey === viewKey ? rows.limit : ROWS_STEP;
  const pending = list.isPending || text !== searchedText || search.isPending;
  const filtered = text !== "" || Object.keys(filter).length > 0;
  const empty = matches.length === 0 && unlistedIds.length === 0;
  const row = { environmentId, canOperate, showProject: projectId === null, onEdit };
  return (
    <View className="gap-3">
      <MemoryOffNotice environment={environment} projectId={projectId} />
      {(loaded?.unreviewedCount ?? 0) > 0 ? (
        <ReviewBanner
          environmentId={environmentId}
          projectId={projectId}
          count={loaded?.unreviewedCount ?? 0}
          canOperate={canOperate}
          showsNewOnly={filter.unreviewedOnly === true}
          onShowNewOnly={(newOnly) => onFilterChange(withNewOnly(filter, newOnly))}
        />
      ) : null}
      <ListSection
        title={environment.label}
        trailing={
          <MemoryTransferMenu
            environmentId={environmentId}
            environmentLabel={environment.label}
            projectId={projectId}
            canOperate={canOperate}
          />
        }
        footer={
          truncated && text === "" && matches.length <= rowLimit
            ? gt`These are the ${{ count: MEMORY_LIST_LIMIT }} newest. Search or choose a project to find the rest.`
            : undefined
        }
      >
        {list.error !== null ? (
          <View className="gap-3 p-4">
            <Text className="text-base text-danger-foreground">{list.error}</Text>
            <Button
              label={gt`Try again`}
              size="compact"
              disabled={list.isPending}
              onPress={list.refresh}
            />
          </View>
        ) : loaded === null || (empty && pending) ? (
          <Text className="p-4 text-base text-foreground-muted">{gt`Loading…`}</Text>
        ) : empty ? (
          <EmptyState
            variant="plain"
            title={filtered ? gt`No matching memories` : gt`Nothing remembered yet`}
            detail={
              filtered
                ? gt`Try other words or fewer filters.`
                : gt`Agents save preferences, decisions and project facts here as they work. You can also add your own, or import what Claude or Codex already knows.`
            }
          />
        ) : null}
        {matches.slice(0, rowLimit).map((memory, index) => (
          <MemoryRow key={memory.id} memory={memory} separated={index > 0} {...row} />
        ))}
        {unlistedIds.map((id) => (
          <UnlistedMemoryRow key={id} id={id} filter={filter} {...row} />
        ))}
      </ListSection>
      {matches.length > rowLimit ? (
        <View className="items-center">
          <Button
            label={gt`Show more`}
            size="compact"
            onPress={() => setRows({ viewKey, limit: rowLimit + ROWS_STEP })}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Memories stay readable while memory is off, so the page says that agents don't use them. */
function MemoryOffNotice({
  environment,
  projectId,
}: {
  readonly environment: SettingsTarget;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  if (isMemoryEnabledForProject(environment.serverConfig, projectId)) return null;
  return (
    <View className="gap-2">
      <Notice
        icon="brain"
        title={
          projectId === null
            ? gt`Memory is off on ${{ environment: environment.label }}`
            : gt`Memory is off for this project`
        }
        message={gt`Agents don't read or save memories here. You can still edit and forget them.`}
      />
      <Button
        label={gt`Open Labs`}
        tone="text"
        size="compact"
        onPress={() => pushSettingsPage(navigation, "SettingsLabs")}
      />
    </View>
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
        limit: MEMORY_LIST_LIMIT,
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
    <View className="gap-2">
      <Notice
        icon="brain"
        title={gt`${plural(
          { count },
          { one: part`${{ count }} new memory`, other: part`${{ count }} new memories` },
        )}`}
        message={gt`Agents saved these. Fix or forget any that are wrong, then mark the rest reviewed.`}
      />
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          label={gt`Mark all reviewed`}
          size="compact"
          loading={busy}
          disabled={!canOperate || data === null}
          onPress={() => void markAll()}
        />
        <Button
          label={showsNewOnly ? gt`Show all` : gt`Show new`}
          tone="text"
          size="compact"
          onPress={() => onShowNewOnly(!showsNewOnly)}
        />
      </View>
    </View>
  );
}

function MemoryTransferMenu({
  environmentId,
  environmentLabel,
  projectId,
  canOperate,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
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
    Dialog.alert(
      gt`${plural(
        { count },
        {
          one: part`Exported ${{ count }} memory`,
          other: part`Exported ${{ count }} memories`,
        },
      )}`,
      path,
    );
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
    Dialog.alert(
      gt`${plural(
        { count },
        {
          one: part`Imported ${{ count }} memory`,
          other: part`Imported ${{ count }} memories`,
        },
      )}`,
      gt`Already known: ${{ known }}. Skipped: ${{ skipped }}.`,
    );
  };
  const disabled = !canOperate || busy;
  return (
    <Menu
      actions={[
        { id: "export", title: gt`Export as Markdown`, attributes: { disabled } },
        {
          id: "claude",
          title:
            projectId === null
              ? gt`Import from Claude (choose a project first)`
              : gt`Import from Claude`,
          attributes: { disabled: disabled || projectId === null },
        },
        { id: "codex", title: gt`Import from Codex`, attributes: { disabled } },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "export") void runExport();
        else if (nativeEvent.event === "claude" || nativeEvent.event === "codex") {
          void runImport(nativeEvent.event);
        }
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Import or export memories on ${{ environment: environmentLabel }}`}
        accessibilityState={{ busy }}
        className="h-11 w-11 items-center justify-center"
      >
        <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon" type="monochrome" />
      </Pressable>
    </Menu>
  );
}

interface MemoryRowContext {
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
  /** The list covers several projects, so a row names its own. */
  readonly showProject: boolean;
  readonly onEdit: (memory: MemoryRecord) => void;
}

/** A memory the search found beyond the end of the loaded list. */
function UnlistedMemoryRow({
  id,
  filter,
  ...context
}: MemoryRowContext & { readonly id: MemoryId; readonly filter: MemoryListFilter }) {
  const { data } = useEnvironmentQuery(
    memoryEnvironment.getMemory({ environmentId: context.environmentId, input: { id } }),
  );
  const memory = data?.memory ?? null;
  if (memory === null || filterMemories([memory], filter).length === 0) return null;
  return <MemoryRow memory={memory} separated {...context} />;
}

function MemoryRow({
  environmentId,
  memory,
  canOperate,
  showProject,
  separated,
  onEdit,
}: MemoryRowContext & { readonly memory: MemoryRecord; readonly separated: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const update = useAtomCommand(memoryEnvironment.updateMemory, { reportFailure: false });
  const markReviewed = useAtomCommand(memoryEnvironment.markMemoriesReviewed, {
    reportFailure: false,
  });
  const retract = useAtomCommand(memoryEnvironment.retractMemory, { reportFailure: false });
  const { id, title, pinned, scope } = memory;
  const { threadId } = memory.provenance;
  const isNew = memory.reviewedAt === null;
  const act = async (action: "pin" | "review" | "forget") => {
    setBusy(true);
    if (action === "pin") {
      await reportMemoryFailure(
        await update({ environmentId, input: { id, pinned: !pinned } }),
        pinned ? gt`Could not unpin "${{ title }}"` : gt`Could not pin "${{ title }}"`,
      );
    } else if (action === "review") {
      await reportMemoryFailure(
        await markReviewed({ environmentId, input: { ids: [id] } }),
        gt`Could not mark "${{ title }}" reviewed`,
      );
    } else {
      await reportMemoryFailure(
        await retract({ environmentId, input: { id } }),
        gt`Could not forget "${{ title }}"`,
      );
    }
    setBusy(false);
  };
  const about = [
    ...(pinned ? [gt({ context: "badge on a pinned memory" })`Pinned`] : []),
    m(MEMORY_KIND_LABELS[memory.kind]),
    ...(scope.type === "global" ? [m(MEMORY_SCOPE_LABELS.global)] : []),
    ...(scope.type !== "global" && showProject ? [scope.scopeKey] : []),
    ...(scope.type === "path" ? [scope.pathPrefix] : []),
  ].join(" · ");
  const disabled = !canOperate || busy;
  return (
    <View
      className={
        separated
          ? "flex-row items-start gap-1 border-t border-border-subtle px-4 py-3"
          : "flex-row items-start gap-1 px-4 py-3"
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityHint={open ? gt`Hide details` : gt`Show details`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="min-w-0 flex-1 gap-1 active:opacity-70"
      >
        <Text textRole="body" className="text-foreground">
          {title}
        </Text>
        <Text className="text-sm text-foreground-muted">{memory.summary}</Text>
        <Text textRole="footnote" className="text-foreground-muted">
          {isNew ? (
            <Text textRole="footnote" className="font-t3-medium text-primary-text">
              {gt({ context: "badge, nobody has reviewed this memory yet" })`New`}
              {" · "}
            </Text>
          ) : null}
          {about}
          {" · "}
          <RelativeTime timestamp={memory.updatedAt} />
        </Text>
        {open ? (
          <View className="gap-2 pt-2">
            {memory.body === memory.summary ? null : (
              <Text className="text-sm text-foreground">{memory.body}</Text>
            )}
            {memory.symbols.length > 0 ? (
              <Text className="font-mono text-sm text-foreground-muted">
                {memory.symbols.join("  ")}
              </Text>
            ) : null}
            {memory.cues.length > 0 ? (
              <Text className="text-sm text-foreground-muted">
                {gt`Search words: ${{ words: memory.cues.join(", ") }}`}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>
      <Menu
        actions={[
          { id: "edit", title: gt`Edit`, attributes: { disabled } },
          ...(isNew ? [{ id: "review", title: gt`Mark reviewed`, attributes: { disabled } }] : []),
          {
            id: "pin",
            title: pinned
              ? gt({ context: "verb, keep a memory at the top" })`Unpin`
              : gt({ context: "verb, keep a memory at the top" })`Pin`,
            attributes: { disabled },
          },
          ...(threadId === null ? [] : [{ id: "thread", title: gt`Open source thread` }]),
          {
            id: "forget",
            title: gt({ context: "verb, make agents forget a memory" })`Forget`,
            attributes: { destructive: true, disabled },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          const action = nativeEvent.event;
          if (action === "edit") onEdit(memory);
          else if (action === "pin" || action === "review") void act(action);
          else if (action === "thread" && threadId !== null) {
            selectDetail({
              name: "Thread",
              params: { environmentId: String(environmentId), threadId: String(threadId) },
            });
          } else if (action === "forget") {
            void Dialog.confirm({
              title: gt`Forget "${{ title }}"?`,
              message: gt`Agents will no longer know it. This cannot be undone.`,
              confirmText: gt({ context: "verb, make agents forget a memory" })`Forget`,
              destructive: true,
              onConfirm: () => void act("forget"),
            });
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Actions for ${{ title }}`}
          className="h-11 w-11 items-center justify-center"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}
