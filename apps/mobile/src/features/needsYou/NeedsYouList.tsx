import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import type { NeedsYouEntry, NeedsYouSection } from "@t3tools/client-runtime/state/needs-you";
import {
  NEEDS_YOU_SECTION_TITLES,
  needsYouAsks,
  needsYouRelation,
  noLongerWaitsMessage,
} from "@t3tools/client-runtime/state/needs-you-copy";
import {
  type NeedsYouSession,
  needsYouFocusStatus,
  needsYouRows,
} from "@t3tools/client-runtime/state/needs-you-session";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { needsYou } from "../../state/needsYou";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { selectedThreadRowColors } from "../threads/thread-list-row-appearance";

const NOT_READ = Atom.make(AsyncResult.success(null));
const ESTIMATED_ROW_HEIGHT = 64;
const SKELETON_ROWS = [0, 1, 2, 3];

// The marks a thread's own row uses for the same waits.
const KIND_MARK: Record<
  NeedsYouEntry["kind"],
  { readonly icon: AppSymbolName; readonly text: string; readonly tint: string }
> = {
  approval: {
    icon: "exclamationmark.shield.fill",
    text: "text-warning-foreground",
    tint: "accent-warning-foreground",
  },
  question: {
    icon: "questionmark.circle.fill",
    text: "text-adaptive-indigo-600-300",
    tint: "accent-adaptive-indigo-600-300",
  },
  card: {
    icon: "key",
    text: "text-adaptive-indigo-600-300",
    tint: "accent-adaptive-indigo-600-300",
  },
  action: {
    icon: "person.crop.circle.badge.exclamationmark.fill",
    text: "text-adaptive-indigo-600-300",
    tint: "accent-adaptive-indigo-600-300",
  },
  guest: {
    icon: "person.fill",
    text: "text-adaptive-fuchsia-600-300",
    tint: "accent-adaptive-fuchsia-600-300",
  },
  "workflow-question": {
    icon: "flowchart",
    text: "text-warning-foreground",
    tint: "accent-warning-foreground",
  },
  "workflow-paused": {
    icon: "pause.fill",
    text: "text-danger-foreground",
    tint: "accent-danger-foreground",
  },
};

export function NeedsYouKindIcon(props: { readonly kind: NeedsYouEntry["kind"] }) {
  const mark = KIND_MARK[props.kind];
  return <SymbolView name={mark.icon} size={16} tintColorClassName={mark.tint} />;
}

/** What an entry asks. A card says which kind it is once it was read. */
export function useNeedsYouAsks(entry: NeedsYouEntry, read: boolean): string {
  const m = useMessages();
  const body = useAtomValue(read ? needsYou.bodyAtom(entry) : NOT_READ);
  const kind = Option.getOrNull(AsyncResult.value(body))?.kind;
  return needsYouAsks(entry, kind === "secret" || kind === "link" ? kind : null, m);
}

type ListItem =
  | { readonly type: "section"; readonly section: NeedsYouSection; readonly count: number }
  | { readonly type: "entry"; readonly entry: NeedsYouEntry };

function listItems(rows: ReadonlyArray<NeedsYouEntry>): ReadonlyArray<ListItem> {
  // The queue is sorted by section.
  return rows.flatMap((entry, index): ListItem[] => {
    const row: ListItem = { type: "entry", entry };
    const { section } = entry;
    if (rows[index - 1]?.section === section) return [row];
    const count = rows.filter((each) => each.section === section).length;
    return [{ type: "section", section, count }, row];
  });
}

const itemKey = (item: ListItem) =>
  item.type === "section" ? `section:${item.section}` : item.entry.id;

function SectionHeading(props: { readonly section: NeedsYouSection; readonly count: number }) {
  const m = useMessages();
  return (
    <View accessibilityRole="header" accessible className="flex-row gap-2 px-4 pb-1 pt-4">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {m(NEEDS_YOU_SECTION_TITLES[props.section])}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted tabular-nums">
        {props.count}
      </Text>
    </View>
  );
}

function EntryRow(props: {
  readonly entry: NeedsYouEntry;
  readonly selected: boolean;
  readonly state: "sending" | "failed" | "gone" | null;
  readonly read: boolean;
  /** The project and the machine, where there is more than one to tell apart. */
  readonly place: string;
  readonly onPick: (id: string) => void;
}) {
  const { entry, selected, state } = props;
  const muted = selected
    ? selectedThreadRowColors.mutedForegroundClassName
    : "text-foreground-muted";
  const gt = useGT();
  const m = useMessages();
  const asks = useNeedsYouAsks(entry, props.read);
  const parent = "parent" in entry ? entry.parent : null;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityState={{ selected, busy: state === "sending" }}
      onPress={() => props.onPick(entry.id)}
      className={cn(
        "min-h-14 flex-row items-start gap-3 px-4 py-2.5",
        selected ? "bg-thread-selected" : "active:bg-subtle",
        state === "gone" && "opacity-60",
      )}
    >
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="h-5 w-5 items-center justify-center"
      >
        {state === "sending" ? (
          <AppActivityIndicator size="small" />
        ) : state === "failed" ? (
          <SymbolView
            name="exclamationmark.circle.fill"
            size={16}
            tintColorClassName="accent-danger-foreground"
          />
        ) : (
          <NeedsYouKindIcon kind={entry.kind} />
        )}
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-baseline gap-2">
          <Text
            textRole="body"
            className={cn(
              "min-w-0 flex-1 font-t3-medium",
              selected ? selectedThreadRowColors.foregroundClassName : "text-foreground",
            )}
            numberOfLines={1}
          >
            {entry.title}
          </Text>
          {entry.since === null ? null : (
            <Text textRole="footnote" className={cn("text-right tabular-nums", muted)}>
              <RelativeTime timestamp={entry.since} />
            </Text>
          )}
        </View>
        <Text textRole="footnote" className={muted} numberOfLines={2}>
          {state === "gone" ? (
            noLongerWaitsMessage(m)
          ) : state === "failed" ? (
            <Text className="text-danger-foreground">{gt`Not answered`}</Text>
          ) : (
            <Text className={KIND_MARK[entry.kind].text}>{asks}</Text>
          )}
          {parent === null ? "" : ` · ${needsYouRelation(parent, m)}`}
        </Text>
        {props.place === "" ? null : (
          <Text textRole="footnote" className={muted} numberOfLines={1}>
            {props.place}
          </Text>
        )}
      </View>
    </RowPressable>
  );
}

function ListSkeleton() {
  const gt = useGT();
  return (
    <View accessible accessibilityLabel={gt`Loading`} className="gap-5 p-4">
      {SKELETON_ROWS.map((row) => (
        <View key={row} className="gap-2">
          <View className="h-4 w-3/5 rounded bg-subtle" />
          <View className="h-3 w-2/5 rounded bg-subtle" />
        </View>
      ))}
    </View>
  );
}

/** What the list cannot show as rows. */
function Missing(props: { readonly machines: string; readonly unlisted: number }) {
  const { machines, unlisted } = props;
  const gt = useGT();
  const selectTab = useSelectWorkspaceTab();
  return (
    <View className="gap-2 px-4 py-3">
      {machines === "" ? null : (
        <>
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`Could not list the workflows on ${{ machines }}.`}
          </Text>
          <Button label={gt`Try again`} onPress={() => needsYou.retryWorkflows(appAtomRegistry)} />
        </>
      )}
      {unlisted === 0 ? null : (
        <Button
          tone="text"
          label={gt`${plural(
            { count: unlisted },
            {
              one: part`${{ count: unlisted }} more on the Workflows page`,
              other: part`${{ count: unlisted }} more on the Workflows page`,
            },
          )}`}
          onPress={() => selectTab("workflows")}
        />
      )}
    </View>
  );
}

export function NeedsYouList(props: {
  readonly session: NeedsYouSession;
  /** The cards that were opened, by id. Asking what the others want would load them. */
  readonly readCards: ReadonlySet<string>;
  readonly onPick: (id: string) => void;
}) {
  const { session, readCards } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const loading = useAtomValue(needsYou.loadingAtom);
  const failed = useAtomValue(needsYou.failedWorkflowsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const list = useRef<LegendListRef>(null);
  const rows = needsYouRows(session);
  const items = listItems(rows);
  const focusedId = session.focused?.id ?? null;
  const gone = needsYouFocusStatus(session) === "gone";
  const reveal = useEffectEvent((id: string) => {
    const index = items.findIndex((item) => item.type === "entry" && item.entry.id === id);
    if (index !== -1) void list.current?.scrollIndexIntoView({ index, animated: false });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- brings the row the keys or an answer moved to into view, in the native scroll view
  useEffect(() => {
    if (focusedId !== null) reveal(focusedId);
  }, [focusedId]);

  const missing = failed.length > 0 || unlisted > 0;
  if (rows.length === 0 && !missing) {
    return loading ? (
      <ListSkeleton />
    ) : (
      <ScrollView contentContainerClassName="grow justify-center">
        <EmptyState
          variant="plain"
          title={gt`Nothing needs you`}
          detail={gt`Approvals, questions, paused workflows and guest messages show up here.`}
        />
      </ScrollView>
    );
  }

  const projectTitles =
    projects.length > 1
      ? new Map(projects.map((each) => [`${each.environmentId}:${each.id}`, each.title]))
      : null;
  const machines = new Map(environments.map((each) => [each.environmentId, each]));
  const placeOf = (entry: NeedsYouEntry) => {
    const showsMachine = environments.length > 1 || entry.section === "unreachable";
    return [
      "projectId" in entry
        ? projectTitles?.get(`${entry.environmentId}:${entry.projectId}`)
        : undefined,
      showsMachine ? machines.get(entry.environmentId)?.label : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const stateOf = (entry: NeedsYouEntry) =>
    session.sending.has(entry.id)
      ? "sending"
      : gone && entry.id === focusedId
        ? "gone"
        : session.errors.has(entry.id)
          ? "failed"
          : null;
  // A list at its top stays there, and one that fits on the screen has no other place to be.
  const keepsReaderPlace = () => {
    const state = list.current?.getState();
    return state !== undefined && state.scroll > 0 && state.contentLength > state.scrollLength;
  };
  return (
    // oxlint-disable-next-line t3code/require-registered-list-scroll -- the page lies below a solid bar, so nothing scrolls under it
    <LegendList
      ref={list}
      data={items}
      keyExtractor={itemKey}
      getItemType={(item) => item.type}
      extraData={{ session, readCards, projectTitles, machines }}
      estimatedItemSize={ESTIMATED_ROW_HEIGHT}
      maintainVisibleContentPosition={{
        data: true,
        size: true,
        shouldRestorePosition: keepsReaderPlace,
      }}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      renderItem={({ item }) =>
        item.type === "section" ? (
          <SectionHeading section={item.section} count={item.count} />
        ) : (
          <EntryRow
            entry={item.entry}
            selected={item.entry.id === focusedId}
            state={stateOf(item.entry)}
            read={readCards.has(item.entry.id)}
            place={placeOf(item.entry)}
            onPick={props.onPick}
          />
        )
      }
      ListFooterComponent={
        missing ? (
          <Missing
            machines={failed.map((id) => machines.get(id)?.label ?? id).join(", ")}
            unlisted={unlisted}
          />
        ) : null
      }
    />
  );
}
