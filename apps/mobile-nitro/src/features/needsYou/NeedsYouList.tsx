import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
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
import { msg, part as gtPart, plural } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import {
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { needsYou } from "../../state/needsYou.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";

const NOT_READ = Atom.make(AsyncResult.success(null));
const ESTIMATED_ROW_HEIGHT = 64;
const SKELETON_ROWS = [0, 1, 2, 3];
const REVEAL_MS = 400;

// The marks a thread's own row uses for the same waits.
const KIND_MARK: Record<
  NeedsYouEntry["kind"],
  { readonly icon: string; readonly color: (theme: Theme) => string }
> = {
  approval: {
    icon: "exclamationmark.shield.fill",
    color: (theme) => theme.warningForeground,
  },
  question: { icon: "questionmark.circle.fill", color: (theme) => theme.input },
  card: { icon: "key", color: (theme) => theme.input },
  action: {
    icon: "person.crop.circle.badge.exclamationmark.fill",
    color: (theme) => theme.input,
  },
  guest: { icon: "person.fill", color: (theme) => theme.request },
  "workflow-question": { icon: "flowchart", color: (theme) => theme.warningForeground },
  "workflow-paused": { icon: "pause.fill", color: (theme) => theme.danger },
};

export function NeedsYouKindIcon(props: { readonly kind: NeedsYouEntry["kind"] }) {
  const theme = useTheme();
  const mark = KIND_MARK[props.kind];
  return <Icon name={mark.icon} size={16} color={mark.color(theme)} />;
}

/** What an entry asks. A card says which kind it is once it was read. */
export function useNeedsYouAsks(entry: NeedsYouEntry, read: boolean): string {
  const m = useMessages();
  const body = useAtomValue(read ? needsYou.bodyAtom(entry) : NOT_READ);
  const kind = Option.getOrNull(AsyncResult.value(body))?.kind;
  return needsYouAsks(entry, kind === "secret" || kind === "link" ? kind : null, m);
}

/** How long an entry waits, or "" for one that does not say. */
export function useNeedsYouAge(entry: NeedsYouEntry): string {
  const m = useMessages();
  return useSyncExternalStore(minuteTick.subscribe, () =>
    entry.since === null ? "" : formatCompactRelativeTime(entry.since, m),
  );
}

interface EntryRowData {
  readonly entry: NeedsYouEntry;
  readonly selected: boolean;
  readonly state: "sending" | "failed" | "gone" | null;
  readonly read: boolean;
  /** The project and the machine, where there is more than one to tell apart. */
  readonly place: string;
  readonly onPick: (id: string) => void;
}

type Rows = {
  top: null;
  section: { readonly section: NeedsYouSection; readonly count: number };
  entry: EntryRowData;
  missing: { readonly machines: string; readonly unlisted: number };
};

function SectionHeading(props: Rows["section"]) {
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 16,
        paddingBottom: 4,
      }}
    >
      <Text fontSize={size("footnote")} fontWeight="medium" color={theme.muted}>
        {m(NEEDS_YOU_SECTION_TITLES[props.section])}
      </Text>
      <Text fontSize={size("footnote")} color={theme.muted}>
        {String(props.count)}
      </Text>
    </View>
  );
}

function EntryRow(props: EntryRowData) {
  const { entry, selected, state } = props;
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  const asks = useNeedsYouAsks(entry, props.read);
  const age = useNeedsYouAge(entry);
  const parent = "parent" in entry ? entry.parent : null;
  const muted = selected ? theme.threadSelectedForegroundMuted : theme.muted;
  const about = [parent === null ? "" : needsYouRelation(parent, m), props.place]
    .filter(Boolean)
    .join(" · ");
  return (
    <Pressable
      onPress={() => props.onPick(entry.id)}
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 12,
        minHeight: 56,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{
        background: selected ? theme.threadSelected : theme.screenClear,
        opacity: state === "gone" ? 0.6 : 1,
      }}
    >
      <View layout={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}>
        {state === "sending" ? (
          <ActivityIndicator layout={{ width: 20, height: 20 }} />
        ) : state === "failed" ? (
          <Icon name="exclamationmark.circle.fill" size={16} color={theme.danger} />
        ) : (
          <NeedsYouKindIcon kind={entry.kind} />
        )}
      </View>
      <View layout={{ flex: 1, gap: 2 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={size("body")}
            fontWeight="medium"
            color={selected ? theme.threadSelectedForeground : theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {entry.title}
          </Text>
          {age === "" ? null : (
            <Text fontSize={size("footnote")} color={muted}>
              {age}
            </Text>
          )}
        </View>
        <Text
          fontSize={size("footnote")}
          color={
            state === "gone"
              ? muted
              : state === "failed"
                ? theme.danger
                : KIND_MARK[entry.kind].color(theme)
          }
          numberOfLines={2}
        >
          {state === "gone"
            ? noLongerWaitsMessage(m)
            : state === "failed"
              ? m(msg("Not answered"))
              : asks}
        </Text>
        {about === "" ? null : (
          <Text fontSize={size("footnote")} color={muted} numberOfLines={1} iosRenderer="label">
            {about}
          </Text>
        )}
      </View>
    </Pressable>
  );
}

/** What the list cannot show as rows. */
function Missing(props: Rows["missing"]) {
  const { machines, unlisted } = props;
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  return (
    <View layout={{ gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
      {machines === "" ? null : (
        <>
          <Text fontSize={size("footnote")} color={theme.muted}>
            {m(msg`Could not list the workflows on ${{ machines }}.`)}
          </Text>
          <Button
            label={m(msg("Try again"))}
            onPress={() => needsYou.retryWorkflows(appAtomRegistry)}
          />
        </>
      )}
      {unlisted === 0 ? null : (
        <Button
          tone="text"
          label={m(
            msg`${plural(
              { count: unlisted },
              {
                one: gtPart`${{ count: unlisted }} more on the Workflows page`,
                other: gtPart`${{ count: unlisted }} more on the Workflows page`,
              },
            )}`,
          )}
          onPress={() => openAppLink({ kind: "workflows" })}
        />
      )}
    </View>
  );
}

const renderers: ListRenderers<Rows> = {
  top: ({ item }) => <View layout={{ height: item.height }} />,
  section: ({ item }) => <SectionHeading {...item.data} />,
  entry: ({ item }) => <EntryRow {...item.data} />,
  missing: ({ item }) => <Missing {...item.data} />,
};

function sameFields<A extends object>(left: A, right: A): boolean {
  return (Object.keys(right) as Array<keyof A>).every((key) => left[key] === right[key]);
}

function createRows() {
  return new ListDataSource<Rows>({
    isContentEqualByType: {
      top: () => true,
      section: (left, right) => sameFields(left.data, right.data),
      entry: (left, right) => sameFields(left.data, right.data),
      missing: (left, right) => sameFields(left.data, right.data),
    },
  });
}

function ListSkeleton() {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ gap: 20, padding: 16 }}>
      {SKELETON_ROWS.map((row) => (
        <View key={row} layout={{ gap: 8 }}>
          <View
            layout={{ width: "60%", height: 16 }}
            style={{ background: theme.subtle, cornerRadius: 4 }}
          />
          <View
            layout={{ width: "40%", height: 12 }}
            style={{ background: theme.subtle, cornerRadius: 4 }}
          />
        </View>
      ))}
      <Text fontSize={12} color="#00000000" numberOfLines={1} iosRenderer="label">
        {m(msg("Loading"))}
      </Text>
    </View>
  );
}

export function NeedsYouList(props: {
  readonly session: NeedsYouSession;
  /** The cards that were opened, by id. Asking what the others want would load them. */
  readonly readCards: ReadonlySet<string>;
  /** The same function each time, or every row is drawn again. */
  readonly onPick: (id: string) => void;
  readonly paddingBottom: number;
}) {
  const { session, readCards } = props;
  const m = useMessages();
  const loading = useAtomValue(needsYou.loadingAtom);
  const failed = useAtomValue(needsYou.failedWorkflowsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const [source] = useState(createRows);
  const rows = needsYouRows(session);
  const focusedId = session.focused?.id ?? null;
  const gone = needsYouFocusStatus(session) === "gone";

  const { onPick } = props;
  const tapped = useRef<string | null>(null);
  const tap = useCallback(
    (id: string) => {
      tapped.current = id;
      onPick(id);
    },
    [onPick],
  );

  const projectTitles =
    projects.length > 1
      ? new Map(projects.map((each) => [`${each.environmentId}:${each.id}`, each.title]))
      : null;
  const machines = new Map(environments.map((each) => [each.environmentId, each.environmentLabel]));
  const placeOf = (entry: NeedsYouEntry) => {
    const showsMachine = environments.length > 1 || entry.section === "unreachable";
    return [
      "projectId" in entry
        ? projectTitles?.get(`${entry.environmentId}:${entry.projectId}`)
        : undefined,
      showsMachine ? machines.get(entry.environmentId) : undefined,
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

  // The queue is sorted by section.
  const items = rows.flatMap((entry, index): ListItem<Rows>[] => {
    const row: ListItem<Rows> = {
      type: "entry",
      key: entry.id,
      data: {
        entry,
        selected: entry.id === focusedId,
        state: stateOf(entry),
        read: readCards.has(entry.id),
        place: placeOf(entry),
        onPick: tap,
      },
    };
    const { section } = entry;
    if (rows[index - 1]?.section === section) return [row];
    const count = rows.filter((each) => each.section === section).length;
    return [{ type: "section", key: section, data: { section, count } }, row];
  });
  const missing = failed.length > 0 || unlisted > 0;
  if (missing) {
    items.push({
      type: "missing",
      key: "missing",
      data: { machines: failed.map((id) => machines.get(id) ?? id).join(", "), unlisted },
    });
  }
  // Android's list keeps its first visible row in place, also at its top. This one never moves.
  if (Platform.OS === "android") items.unshift({ type: "top", key: "top", height: 1, data: null });
  useLayoutEffect(() => source.replaceData(items), [source, items]);

  // The row the keys or an answer moved to comes into view. A tapped one is there already.
  const [revealed, setRevealed] = useState<string | null>(null);
  useEffect(() => {
    const moved = focusedId !== null && focusedId !== tapped.current;
    tapped.current = null;
    setRevealed(moved ? focusedId : null);
    if (!moved) return;
    const timer = setTimeout(() => setRevealed(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [focusedId]);

  if (rows.length === 0 && !missing) {
    return loading ? (
      <ListSkeleton />
    ) : (
      <ScrollPage safeArea={false}>
        <ListMessage
          icon="tray"
          title={m(msg("Nothing needs you"))}
          detail={m(msg("Approvals, questions, paused workflows and guest messages show up here."))}
        />
      </ScrollPage>
    );
  }
  return (
    <List
      dataSource={source}
      renderers={renderers}
      estimatedItemSize={ESTIMATED_ROW_HEIGHT}
      contentPadding={{ bottom: props.paddingBottom }}
      layout={{ flex: 1 }}
      {...(revealed === null
        ? {}
        : { anchorItem: { type: "entry" as const, key: revealed, alignment: 0.5 } })}
    />
  );
}
