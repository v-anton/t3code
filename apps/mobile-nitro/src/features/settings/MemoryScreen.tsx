import { useAtomValue } from "@effect/atom-react";
import { MEMORY_KIND_LABELS, MEMORY_SCOPE_LABELS } from "@t3tools/client-runtime/memory-copy";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MemoryId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MemoryKind,
  type MemoryListRpcResult,
  type MemoryNativeSource,
  type MemoryRecord,
  type MemoryScope,
} from "@t3tools/contracts/memory";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentQueryError, reportFailure } from "../../lib/failures.ts";
import type { DetailRoutes, SettingsRoutes } from "../../routes.ts";
import { memoryEnvironment } from "../../state/memory.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentOperateScopesAtom } from "../../state/threadList.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ButtonChip, ChipRow, FilterMenuChip } from "../../ui/MenuChips.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, confirmAlert } from "../../ui/uikit.ts";
import { ActionRow, Note, SETTINGS_SECTION_GAP, SettingsPage, TextBlock } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import {
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";

type Navigation = StackNavigationProp<SettingsRoutes & DetailRoutes>;
type MemoryListFilter = Pick<MemoryFilter, "scopeType" | "kind" | "pinnedOnly" | "unreviewedOnly">;

const SEARCH_DEBOUNCE_MS = 150;
const ROWS_STEP = 25;
const ANY = "any";
const SCOPE_TYPES: ReadonlyArray<MemoryScope["type"]> = ["project", "path", "global"];
const QUIET = { reportFailure: false };

/** apps/mobile's Memory Manager: what the agents of each environment remember. */
export function MemoryScreen() {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const { filters, scope } = useSettingsEnvironmentMenu();
  const { selectedTargets, projectGroups, selectedProjectKey, scopeConfigPending } =
    useSettingsScopeFilter();
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const targets = memoryManagerTargets(
    selectedTargets,
    selectedProjectKey === null ? null : (project?.members.map((member) => member.project) ?? []),
  );
  const operateScopes = useAtomValue(environmentOperateScopesAtom);
  const addTargets = targets.filter(
    ({ environment }) => operateScopes.get(environment.environmentId)?.canOperate === true,
  );
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<MemoryListFilter>({});
  const addMemory = async () => {
    const index =
      addTargets.length === 1
        ? 0
        : await chooseOption(
            m(msg("Add a memory")),
            addTargets.map(({ environment }) => ({ title: environment.label, selected: false })),
          );
    const target = addTargets[index];
    if (target === undefined) return;
    navigation.push("MemoryForm", {
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      memory: null,
    });
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: m(msg({ context: "what agents remember" })`Memory`),
          ...(scope === null ? {} : { subtitle: scope }),
        }}
        search={{
          placeholder: m(msg("Search memories")),
          onChange: setQuery,
          debounceMs: SEARCH_DEBOUNCE_MS,
        }}
        {...(filters === null ? {} : { filters })}
        {...(addTargets.length === 0
          ? {}
          : {
              actions: {
                items: [{ id: "add", title: m(msg("Add memory")), systemImage: "plus" }],
                onSelect: () => void addMemory(),
              },
            })}
      />
      <SettingsPage lazy>
        {targets.length === 0 ? (
          <Note key="empty">
            {scopeConfigPending
              ? m(msg("Loading…"))
              : selectedProjectKey === null
                ? m(msg("Connect an environment to see what its agents remember."))
                : m(msg("Select a project with a checkout on a connected environment."))}
          </Note>
        ) : (
          <MemoryFilters key="filters" filter={filter} onChange={setFilter} />
        )}
        {targets.map(({ environment, projectId }) => (
          <EnvironmentMemories
            key={`${environment.environmentId}:${projectId}`}
            environment={environment}
            projectId={projectId}
            query={query}
            filter={filter}
            onFilterChange={setFilter}
          />
        ))}
      </SettingsPage>
    </View>
  );
}

function MemoryFilters({
  filter,
  onChange,
}: {
  readonly filter: MemoryListFilter;
  readonly onChange: (filter: MemoryListFilter) => void;
}) {
  const m = useMessages();
  const { scopeType, kind, pinnedOnly, unreviewedOnly } = filter;
  const anywhere = m(msg({ context: "filter, wherever a memory applies" })`Anywhere`);
  const everyKind = m(msg("Every kind"));
  return (
    <ChipRow inset={0}>
      <FilterMenuChip
        key="scope"
        label={scopeType === undefined ? anywhere : m(MEMORY_SCOPE_LABELS[scopeType])}
        accessibilityTitle={m(msg("Applies to"))}
        active={scopeType !== undefined}
        items={[
          { id: ANY, title: anywhere, group: "scope", on: scopeType === undefined },
          ...SCOPE_TYPES.map((id) => ({
            id,
            title: m(MEMORY_SCOPE_LABELS[id]),
            group: "scope",
            on: id === scopeType,
          })),
        ]}
        onSelect={(id) => {
          const next = SCOPE_TYPES.find((candidate) => candidate === id);
          const { scopeType: _scopeType, ...rest } = filter;
          onChange(next === undefined ? rest : { ...rest, scopeType: next });
        }}
      />
      <FilterMenuChip
        key="kind"
        label={kind === undefined ? everyKind : m(MEMORY_KIND_LABELS[kind])}
        accessibilityTitle={m(msg({ context: "kind of memory" })`Kind`)}
        active={kind !== undefined}
        items={[
          { id: ANY, title: everyKind, group: "kind", on: kind === undefined },
          ...MemoryKind.literals.map((id) => ({
            id,
            title: m(MEMORY_KIND_LABELS[id]),
            group: "kind",
            on: id === kind,
          })),
        ]}
        onSelect={(id) => {
          const next = MemoryKind.literals.find((candidate) => candidate === id);
          const { kind: _kind, ...rest } = filter;
          onChange(next === undefined ? rest : { ...rest, kind: next });
        }}
      />
      <ButtonChip
        key="pinned"
        chip={{
          id: "pinned",
          icon: "pin",
          label: m(msg({ context: "filter, only pinned memories" })`Pinned`),
          active: pinnedOnly === true,
          onPress: () => {
            const { pinnedOnly: on, ...rest } = filter;
            onChange(on ? rest : { ...rest, pinnedOnly: true });
          },
        }}
      />
      <ButtonChip
        key="new"
        chip={{
          id: "new",
          icon: "sparkles",
          label: m(msg({ context: "filter, only memories nobody has reviewed yet" })`New`),
          active: unreviewedOnly === true,
          onPress: () => onChange(withNewOnly(filter, !unreviewedOnly)),
        }}
      />
    </ChipRow>
  );
}

function withNewOnly(filter: MemoryListFilter, newOnly: boolean): MemoryListFilter {
  const { unreviewedOnly: _unreviewedOnly, ...rest } = filter;
  return newOnly ? { ...rest, unreviewedOnly: true } : rest;
}

interface MemoryScopeProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly canOperate: boolean;
}

function EnvironmentMemories({
  environment,
  projectId,
  query,
  filter,
  onFilterChange,
}: {
  readonly environment: SettingsTarget;
  readonly projectId: ProjectId | null;
  /** What was typed, once typing has paused. */
  readonly query: string;
  readonly filter: MemoryListFilter;
  readonly onFilterChange: (filter: MemoryListFilter) => void;
}) {
  const m = useMessages();
  const { environmentId } = environment;
  const target = projectId === null ? {} : { projectId };
  const canOperate = useAtomValue(memoryEnvironment.saveMemory.permissionAtom(environmentId));
  const listAtom = memoryEnvironment.listMemories({
    environmentId,
    input: { ...target, ...filter, status: "active", limit: MEMORY_LIST_LIMIT },
  });
  const list = useAtomValue(listAtom);
  const listed = AsyncResult.getOrElse(list, () => null);
  // The rows stay while another filter loads, so the page does not flash.
  const [lastListed, setLastListed] = useState<MemoryListRpcResult | null>(null);
  if (listed !== null && listed !== lastListed) setLastListed(listed);
  const loaded = listed ?? lastListed;

  const text = memorySearchText(query);
  const search = useOptionalAtomValue(
    text === ""
      ? null
      : memoryEnvironment.searchMemories({
          environmentId,
          input: {
            ...target,
            query: text,
            ...(filter.kind === undefined ? {} : { kind: filter.kind }),
            limit: MEMORY_SEARCH_LIMIT,
          },
        }),
  );
  const { matches, unlistedIds, truncated } = memoryManagerRows(
    loaded?.memories ?? [],
    search === null ? [] : AsyncResult.getOrElse(search, () => ({ hits: [] })).hits,
    text,
  );
  // Another search or filter starts from the first rows again.
  const viewKey = JSON.stringify([text, filter]);
  const [rows, setRows] = useState({ viewKey, limit: ROWS_STEP });
  const rowLimit = rows.viewKey === viewKey ? rows.limit : ROWS_STEP;
  const filtered = text !== "" || Object.keys(filter).length > 0;
  const empty = matches.length === 0 && unlistedIds.length === 0;
  const unreviewedCount = loaded?.unreviewedCount ?? 0;
  const scope = { environmentId, projectId, canOperate };
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <MemoryOffNotice environment={environment} projectId={projectId} />
      {unreviewedCount > 0 ? (
        <ReviewSection
          {...scope}
          count={unreviewedCount}
          showsNewOnly={filter.unreviewedOnly === true}
          onShowNewOnly={(newOnly) => onFilterChange(withNewOnly(filter, newOnly))}
        />
      ) : null}
      <GroupedSection
        title={environment.label}
        {...(truncated && text === "" && matches.length <= rowLimit
          ? {
              footer: m(
                msg`These are the ${{ count: MEMORY_LIST_LIMIT }} newest. Search or choose a project to find the rest.`,
              ),
            }
          : {})}
      >
        {list._tag === "Failure" ? (
          <>
            <TextBlock lines={[environmentQueryError(list.cause, m)]} tone="danger" />
            <ActionRow
              icon="arrow.clockwise"
              title={m(msg("Try again"))}
              disabled={list.waiting}
              onPress={() => appAtomRegistry.refresh(listAtom)}
            />
          </>
        ) : loaded === null || (empty && (list.waiting || search?.waiting === true)) ? (
          <TextBlock lines={[m(msg("Loading…"))]} />
        ) : empty ? (
          <TextBlock
            title={filtered ? m(msg("No matching memories")) : m(msg("Nothing remembered yet"))}
            lines={[
              filtered
                ? m(msg("Try other words or fewer filters."))
                : m(
                    msg(
                      "Agents save preferences, decisions and project facts here as they work. You can also add your own, or import what Claude or Codex already knows.",
                    ),
                  ),
            ]}
          />
        ) : null}
        {matches.slice(0, rowLimit).map((memory) => (
          <MemoryRow key={memory.id} memory={memory} {...scope} />
        ))}
        {unlistedIds.map((id) => (
          <UnlistedMemoryRow key={id} id={id} filter={filter} {...scope} />
        ))}
        {matches.length > rowLimit ? (
          <ActionRow
            icon="chevron.down"
            title={m(msg("Show more"))}
            onPress={() => setRows({ viewKey, limit: rowLimit + ROWS_STEP })}
          />
        ) : null}
      </GroupedSection>
      <TransferSection {...scope} />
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
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  if (isMemoryEnabledForProject(environment.serverConfig, projectId)) return null;
  return (
    <GroupedSection>
      <TextBlock
        title={
          projectId === null
            ? m(msg`Memory is off on ${{ environment: environment.label }}`)
            : m(msg("Memory is off for this project"))
        }
        lines={[
          m(msg("Agents don't read or save memories here. You can still edit and forget them.")),
        ]}
      />
      <ActionRow icon="flask" title={m(msg("Open Labs"))} onPress={() => navigation.push("Labs")} />
    </GroupedSection>
  );
}

function ReviewSection({
  environmentId,
  projectId,
  canOperate,
  count,
  showsNewOnly,
  onShowNewOnly,
}: MemoryScopeProps & {
  readonly count: number;
  readonly showsNewOnly: boolean;
  readonly onShowNewOnly: (newOnly: boolean) => void;
}) {
  const m = useMessages();
  const [busy, setBusy] = useState(false);
  const unreviewed = AsyncResult.getOrElse(
    useAtomValue(
      memoryEnvironment.listMemories({
        environmentId,
        input: {
          ...(projectId === null ? {} : { projectId }),
          status: "active",
          unreviewedOnly: true,
          limit: MEMORY_LIST_LIMIT,
        },
      }),
    ),
    () => null,
  );
  const markAll = async () => {
    if (unreviewed === null) return;
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      memoryEnvironment.markMemoriesReviewed,
      { environmentId, input: { ids: unreviewed.memories.map(({ id }) => id) } },
      QUIET,
    );
    setBusy(false);
    if (result._tag === "Success") onShowNewOnly(false);
    else reportFailure(m(msg("Could not mark the memories reviewed")), result);
  };
  return (
    <GroupedSection>
      <TextBlock
        title={m(
          msg`${plural(
            { count },
            { one: part`${{ count }} new memory`, other: part`${{ count }} new memories` },
          )}`,
        )}
        lines={[
          m(
            msg(
              "Agents saved these. Fix or forget any that are wrong, then mark the rest reviewed.",
            ),
          ),
        ]}
      />
      <ActionRow
        icon="checkmark.circle"
        title={m(msg("Mark all reviewed"))}
        busy={busy}
        disabled={!canOperate || unreviewed === null}
        onPress={() => void markAll()}
      />
      <ActionRow
        icon="eye"
        title={showsNewOnly ? m(msg("Show all")) : m(msg("Show new"))}
        onPress={() => onShowNewOnly(!showsNewOnly)}
      />
    </GroupedSection>
  );
}

function TransferSection({ environmentId, projectId, canOperate }: MemoryScopeProps) {
  const m = useMessages();
  const [busy, setBusy] = useState<"export" | MemoryNativeSource | null>(null);
  const target = projectId === null ? {} : { projectId };
  const runExport = async () => {
    setBusy("export");
    const result = await runAtomCommand(
      appAtomRegistry,
      memoryEnvironment.exportMemoryMarkdown,
      { environmentId, input: target },
      QUIET,
    );
    setBusy(null);
    if (result._tag === "Failure") {
      reportFailure(m(msg("Could not export the memories")), result);
      return;
    }
    const { count, path } = result.value;
    alert(
      m(
        msg`${plural(
          { count },
          {
            one: part`Exported ${{ count }} memory`,
            other: part`Exported ${{ count }} memories`,
          },
        )}`,
      ),
      path,
    );
  };
  const runImport = async (source: MemoryNativeSource) => {
    setBusy(source);
    const result = await runAtomCommand(
      appAtomRegistry,
      memoryEnvironment.importNativeMemories,
      { environmentId, input: { ...target, source } },
      QUIET,
    );
    setBusy(null);
    if (result._tag === "Failure") {
      reportFailure(m(msg("Could not import the memories")), result);
      return;
    }
    const { imported: count, deduplicated: known, skipped } = result.value;
    alert(
      m(
        msg`${plural(
          { count },
          {
            one: part`Imported ${{ count }} memory`,
            other: part`Imported ${{ count }} memories`,
          },
        )}`,
      ),
      m(msg`Already known: ${{ known }}. Skipped: ${{ skipped }}.`),
    );
  };
  const disabled = !canOperate || busy !== null;
  return (
    <GroupedSection>
      <ActionRow
        icon="square.and.arrow.up"
        title={m(msg("Export as Markdown"))}
        busy={busy === "export"}
        disabled={disabled}
        onPress={() => void runExport()}
      />
      <ActionRow
        icon="tray.and.arrow.down"
        title={
          projectId === null
            ? m(msg("Import from Claude (choose a project first)"))
            : m(msg("Import from Claude"))
        }
        busy={busy === "claude"}
        disabled={disabled || projectId === null}
        onPress={() => void runImport("claude")}
      />
      <ActionRow
        icon="tray.and.arrow.down"
        title={m(msg("Import from Codex"))}
        busy={busy === "codex"}
        disabled={disabled}
        onPress={() => void runImport("codex")}
      />
    </GroupedSection>
  );
}

/** A memory the search found beyond the end of the loaded list. */
function UnlistedMemoryRow({
  id,
  filter,
  ...scope
}: MemoryScopeProps & { readonly id: MemoryId; readonly filter: MemoryListFilter }) {
  const result = useAtomValue(
    memoryEnvironment.getMemory({ environmentId: scope.environmentId, input: { id } }),
  );
  const memory = AsyncResult.getOrElse(result, () => null)?.memory ?? null;
  if (memory === null || filterMemories([memory], filter).length === 0) return null;
  return <MemoryRow memory={memory} {...scope} />;
}

function MemoryRow({
  environmentId,
  projectId,
  canOperate,
  memory,
}: MemoryScopeProps & { readonly memory: MemoryRecord }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { id, title, pinned, scope } = memory;
  const { threadId } = memory.provenance;
  const isNew = memory.reviewedAt === null;
  const act = async (action: "pin" | "review" | "forget") => {
    setBusy(true);
    if (action === "pin") {
      reportFailure(
        pinned ? m(msg`Could not unpin "${{ title }}"`) : m(msg`Could not pin "${{ title }}"`),
        await runAtomCommand(
          appAtomRegistry,
          memoryEnvironment.updateMemory,
          { environmentId, input: { id, pinned: !pinned } },
          QUIET,
        ),
      );
    } else if (action === "review") {
      reportFailure(
        m(msg`Could not mark "${{ title }}" reviewed`),
        await runAtomCommand(
          appAtomRegistry,
          memoryEnvironment.markMemoriesReviewed,
          { environmentId, input: { ids: [id] } },
          QUIET,
        ),
      );
    } else {
      reportFailure(
        m(msg`Could not forget "${{ title }}"`),
        await runAtomCommand(
          appAtomRegistry,
          memoryEnvironment.retractMemory,
          { environmentId, input: { id } },
          QUIET,
        ),
      );
    }
    setBusy(false);
  };
  const confirmForget = async () => {
    const confirmed = await confirmAlert({
      title: m(msg`Forget "${{ title }}"?`),
      message: m(msg("Agents will no longer know it. This cannot be undone.")),
      confirmTitle: m(msg({ context: "verb, make agents forget a memory" })`Forget`),
      destructive: true,
    });
    if (confirmed) await act("forget");
  };
  const about = [
    ...(pinned ? [m(msg({ context: "badge on a pinned memory" })`Pinned`)] : []),
    m(MEMORY_KIND_LABELS[memory.kind]),
    ...(scope.type === "global" ? [m(MEMORY_SCOPE_LABELS.global)] : []),
    // Without a project picked the list covers several, so a row names its own.
    ...(scope.type !== "global" && projectId === null ? [scope.scopeKey] : []),
    ...(scope.type === "path" ? [scope.pathPrefix] : []),
    formatCompactRelativeTime(memory.updatedAt, m),
  ].join(" · ");
  const details = [
    memory.body === memory.summary ? null : memory.body,
    memory.symbols.length === 0 ? null : memory.symbols.join("  "),
    memory.cues.length === 0 ? null : m(msg`Search words: ${{ words: memory.cues.join(", ") }}`),
  ].filter((line) => line !== null);
  const disabled = !canOperate || busy;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 4,
        paddingLeft: 18,
        paddingRight: 10,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Pressable onPress={() => setOpen(!open)} layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {title}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {memory.summary}
        </Text>
        <View layout={{ flexDirection: "row", gap: 6 }}>
          {isNew ? (
            <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
              {m(msg({ context: "badge, nobody has reviewed this memory yet" })`New`)}
            </Text>
          ) : null}
          <Text fontSize={13} color={theme.muted} numberOfLines={0} layout={{ flex: 1 }}>
            {about}
          </Text>
        </View>
        {open
          ? details.map((line) => (
              <Text key={line} fontSize={14} color={theme.foreground} numberOfLines={0}>
                {line}
              </Text>
            ))
          : null}
      </Pressable>
      <EllipsisMenu
        accessibilityTitle={m(msg`Actions for ${{ title }}`)}
        items={[
          { id: "edit", title: m(msg("Edit")), disabled },
          ...(isNew ? [{ id: "review", title: m(msg("Mark reviewed")), disabled }] : []),
          {
            id: "pin",
            title: pinned
              ? m(msg({ context: "verb, keep a memory at the top" })`Unpin`)
              : m(msg({ context: "verb, keep a memory at the top" })`Pin`),
            disabled,
          },
          ...(threadId === null ? [] : [{ id: "thread", title: m(msg("Open source thread")) }]),
          {
            id: "forget",
            title: m(msg({ context: "verb, make agents forget a memory" })`Forget`),
            destructive: true,
            disabled,
          },
        ]}
        onSelect={(action) => {
          if (action === "edit") {
            navigation.push("MemoryForm", { environmentId, projectId, memory });
          } else if (action === "pin" || action === "review") void act(action);
          else if (action === "forget") void confirmForget();
          else if (action === "thread" && threadId !== null) {
            navigation.push("Thread", { environmentId, threadId, title: "", subtitle: "" });
          }
        }}
      />
    </View>
  );
}
