import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { createNeedsYouAnswers } from "@t3tools/client-runtime/state/needs-you-answers";
import {
  needsYouKeyHints,
  needsYouRelation,
  noLongerWaitsMessage,
} from "@t3tools/client-runtime/state/needs-you-copy";
import {
  createNeedsYouSessionAtom,
  type NeedsYouFocusStatus,
  type NeedsYouKeyPress,
  needsYouFocusStatus,
  needsYouKeyAction,
  needsYouOpenCards,
  needsYouRows,
} from "@t3tools/client-runtime/state/needs-you-session";
import type { RequestAnswerPresses } from "@t3tools/client-runtime/state/request-answer-host";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View, type ViewProps, type ViewRef } from "nitro-ui-renderer";
import {
  Activity,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useMessages } from "../../i18n/messages.ts";
import { SEND_ANSWER_KEYS } from "../../lib/useAnswerPresses.ts";
import { goBackInActiveStack } from "../../navigation/rootNavigation.ts";
import { DetailColumnWidthContext, useIsSplitExpanded } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { needsYou } from "../../state/needsYou.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useBottomInset, useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { announce, dismissKeyboard } from "../../ui/uikit.ts";
import {
  type HardwareKeyboardCommand,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands.ts";
import { EmbedWidthContext } from "../thread/embedWidth.ts";
import { accessLabel } from "../thread/LinkRequestCard.tsx";
import {
  NeedsYouKindIcon,
  NeedsYouList,
  useNeedsYouAge,
  useNeedsYouAsks,
} from "./NeedsYouList.tsx";
import { type NeedsYouActions, NeedsYouRequest, useCanAnswer } from "./NeedsYouRequest.tsx";

// apps/mobile's WorkspaceListDetail: the room both panes need, and the list's share of it.
const BESIDE_MIN_WIDTH = 720;
const LIST_SHARE = 0.36;
const LIST_MIN_WIDTH = 288;
const LIST_MAX_WIDTH = 416;
const REQUEST_MAX_WIDTH = 720;
const PANE_INSET = 16;
// The padding and border of the card that a question sits in.
const CARD_INSET = 17;

const FILL_LAYOUT = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;
const BACK_ACTION = "back";
const NO_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [];

/** Everything that waits on the user, and the request they opened from it. */
export function NeedsYouScreen() {
  const route = useRoute();
  const params = route.params as DetailRoutes["NeedsYou"];
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitExpanded = useIsSplitExpanded();
  const width = useContext(DetailColumnWidthContext);
  // One request is always open beside the list, and none by itself over it.
  const beside = width >= BESIDE_MIN_WIDTH;
  const listWidth = Math.min(LIST_MAX_WIDTH, Math.max(LIST_MIN_WIDTH, width * LIST_SHARE));
  const [sessionAtom] = useState(() =>
    createNeedsYouSessionAtom(needsYou, {
      picksFirst: beside,
      linked: params?.entry ?? null,
    }),
  );
  const session = useAtomValue(sessionAtom);
  const send = useAtomSet(sessionAtom);
  const [answers] = useState(() => createNeedsYouAnswers(appAtomRegistry, needsYou, sessionAtom));
  const presses = useRef<RequestAnswerPresses | null>(null);
  const [usesKeys, setUsesKeys] = useState(false);
  // Held with the entry as it was read: one that asks something else has nothing picked.
  const [armed, setArmed] = useState<{ readonly entry: NeedsYouEntry; readonly index: number }>();

  const { focused } = session;
  const status = needsYouFocusStatus(session);

  // What is typed in a secret or link card is nowhere else, so a card looked at stays as long as
  // it waits.
  const [cards, setCards] = useState<ReadonlyArray<NeedsYouEntry>>([]);
  const kept = needsYouOpenCards(session, cards);
  if (kept !== cards) setCards(kept);

  const pick = useCallback(
    (id: string | null) => send({ type: "focus", id, now: Date.now() }),
    [send],
  );
  useLayoutEffect(
    () => send({ type: "picksFirst", picksFirst: beside, now: Date.now() }),
    [beside, send],
  );
  // A link that finds the page open only changes its route.
  const opened = useRef(params);
  useEffect(() => {
    if (params === opened.current) return;
    opened.current = params;
    if (params?.entry !== undefined) pick(params.entry);
  }, [params, pick]);

  const covers = !beside && focused !== null;
  const showList = useCallback(() => pick(null), [pick]);
  useLayoutEffect(() => {
    if (!covers) return;
    return navigation.addListener("beforeRemove", (event) => {
      const { type } = event.data.action;
      if (type !== "POP" && type !== "GO_BACK") return;
      event.preventDefault();
      showList();
    });
  }, [covers, navigation, showList]);
  useLayoutEffect(() => {
    if (Platform.OS !== "android" || !covers) return;
    navigation.setOptions({ onAndroidBackPress: showList });
    return () => navigation.setOptions({ onAndroidBackPress: undefined });
  }, [covers, navigation, showList]);
  useHardwareKeyboardCommand(covers ? "back" : NO_COMMANDS, showList);

  const actions: NeedsYouActions = {
    begin: (entry, retry) => {
      if (!answers.begin(entry, retry)) return false;
      setArmed(undefined);
      return true;
    },
    disarm: () => setArmed(undefined),
    settle: (entry, failure) =>
      void answers.settle(
        entry,
        failure,
        { resolve: m, access: (access) => accessLabel(access, m) },
        (moveOn) => moveOn(),
      ),
    retry: answers.retry,
    typed: (entry, text) => send({ type: "typed", id: entry.id, text }),
    next: () => send({ type: "next", now: Date.now() }),
    open: (entry) => {
      const { environmentId, title } = entry;
      if ("runId" in entry) {
        navigation.push("WorkflowRun", { environmentId, runId: entry.runId, title });
      } else {
        navigation.push("Thread", {
          environmentId,
          threadId: entry.threadId,
          title,
          subtitle: "",
        });
      }
    },
  };

  const onKey = (press: NeedsYouKeyPress) => {
    setUsesKeys(true);
    if (press.target === "text" && press.key === "Escape") return dismissKeyboard();
    const current = appAtomRegistry.get(sessionAtom);
    const entry = current.focused;
    const now = Date.now();
    const action = needsYouKeyAction(current, press, entry && answers.readBody(entry), now);
    switch (action?.type) {
      case "move":
        return send({ ...action, now });
      case "next":
        return actions.next();
      case "back":
        return covers ? showList() : goBackInActiveStack();
      case "open":
        return entry === null ? undefined : actions.open(entry);
      case "send":
      case "allow":
      case "decline":
        return presses.current?.[action.type]?.();
      case "option":
        // A press on a workflow's choice sends it at once, so a number only picks it.
        if (entry?.kind === "workflow-question") setArmed({ entry, index: action.index });
        else presses.current?.option?.(action.index);
    }
  };
  useHardwareKeyboardCommand("needsYouKey", (_command, press) => {
    if (press) onKey(press);
  });

  const requestOf = (entry: NeedsYouEntry) => {
    const shown = entry.id === focused?.id;
    return (
      <Activity key={entry.id} mode={shown ? "visible" : "hidden"}>
        <NeedsYouRequest
          entry={entry}
          session={session}
          status={shown ? status : null}
          armed={armed?.entry === entry ? armed.index : null}
          numbered={usesKeys}
          presses={presses}
          actions={actions}
        />
      </Activity>
    );
  };

  const empty = needsYouRows(session).length === 0;
  const back = m(msg("Back"));
  const listPadding = useListBottomPadding(24);
  const showsKeys = usesKeys && focused !== null;
  const paddingBottom = showsKeys ? 24 : listPadding;
  const requestWidth = Math.min(REQUEST_MAX_WIDTH, beside ? width - listWidth : width);
  // Android's bar has a Back of its own on any page but the first beside the sidebar.
  const isFirstDetail = navigation.getState().routes[1]?.key === route.key;
  const drawsBack = Platform.OS === "android" && covers && splitExpanded && isFirstDetail;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        {...(covers ? { back: { title: back, onPress: showList } } : {})}
        {...(drawsBack
          ? {
              actions: {
                items: [{ id: BACK_ACTION, title: back, systemImage: "chevron.left" }],
                onSelect: showList,
              },
            }
          : {})}
      />
      <View layout={{ flex: 1, flexDirection: "row" }}>
        <Pane hidden={covers} layout={beside && !empty ? { width: listWidth } : FILL_LAYOUT}>
          <NeedsYouList
            session={session}
            readCards={new Set(kept.map((entry) => entry.id))}
            onPick={pick}
            paddingBottom={paddingBottom}
          />
        </Pane>
        {beside && !empty ? (
          <View layout={{ width: 1 }} style={{ background: theme.border }} />
        ) : null}
        {empty ? null : (
          <Pane hidden={!beside && !covers} layout={beside ? { flex: 1 } : FILL_LAYOUT}>
            <EmbedWidthContext.Provider
              value={Math.max(0, requestWidth - 2 * (PANE_INSET + CARD_INSET))}
            >
              <RequestPane
                entry={focused}
                gone={status === "gone"}
                onOpen={actions.open}
                paddingBottom={paddingBottom}
              >
                {kept.map(requestOf)}
                {focused === null || focused.kind === "card" ? null : requestOf(focused)}
              </RequestPane>
            </EmbedWidthContext.Provider>
          </Pane>
        )}
      </View>
      {showsKeys ? (
        <>
          <View layout={{ height: 1 }} style={{ background: theme.border }} />
          <QueueKeys entry={focused} status={status} />
        </>
      ) : null}
    </View>
  );
}

/** One half of the page. Hidden, it stays laid out, so its list and the cards in it stay as they are. */
function Pane(props: ViewProps & { readonly hidden: boolean }) {
  const { hidden, ...view } = props;
  const native = useRef<ViewRef>(null);
  useLayoutEffect(() => native.current?.setHidden(hidden), [hidden]);
  return <View {...view} ref={native} />;
}

function RequestPane(props: {
  readonly entry: NeedsYouEntry | null;
  readonly gone: boolean;
  readonly onOpen: (entry: NeedsYouEntry) => void;
  readonly paddingBottom: number;
  readonly children: ReactNode;
}) {
  const { entry, onOpen } = props;
  const m = useMessages();
  const theme = useTheme();
  // A request that opens starts at the top.
  const id = entry?.id ?? null;
  const [top, setTop] = useState({ id, key: "request" });
  if (top.id !== id) setTop({ id, key: "request" });
  return (
    <ScrollPage
      lazy
      alwaysBounces
      safeArea={false}
      scrollTo={top}
      paddingTop={12}
      paddingBottom={props.paddingBottom}
      paddingHorizontal={PANE_INSET}
    >
      {/* One block, so the list never takes a card with typed text for another row. */}
      <View key="request" layout={{ gap: 16, maxWidth: REQUEST_MAX_WIDTH }}>
        {entry === null ? (
          <Text
            fontSize={16}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24, paddingBottom: 24 }}
          >
            {m(msg("Pick a request to read it."))}
          </Text>
        ) : (
          <RequestHeading
            key={entry.id}
            entry={entry}
            gone={props.gone}
            onOpen={() => onOpen(entry)}
          />
        )}
        {props.children}
      </View>
    </ScrollPage>
  );
}

/** Mounted once for each request, as two in a row can have the same title. */
function RequestHeading(props: {
  readonly entry: NeedsYouEntry;
  readonly gone: boolean;
  readonly onOpen: () => void;
}) {
  const { entry } = props;
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  const asks = useNeedsYouAsks(entry, entry.kind === "card");
  const age = useNeedsYouAge(entry);
  const parent = "parent" in entry ? entry.parent : null;
  const show = useEffectEvent(() => announce(`${entry.title}, ${asks}`));
  useLayoutEffect(() => {
    show();
    return () => dismissKeyboard();
  }, []);
  return (
    <Pressable onPress={props.onOpen} layout={{ minHeight: 48, gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={size("title")}
          fontWeight="bold"
          color={theme.foreground}
          layout={{ flexShrink: 1 }}
        >
          {entry.title}
        </Text>
        <Icon name="chevron.right" size={14} color={theme.chevron} />
      </View>
      <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View layout={{ paddingTop: 2 }}>
          <NeedsYouKindIcon kind={entry.kind} />
        </View>
        <Text fontSize={size("footnote")} color={theme.muted} layout={{ flex: 1 }}>
          {[
            props.gone ? noLongerWaitsMessage(m) : asks,
            parent === null ? "" : needsYouRelation(parent, m),
            age,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
    </Pressable>
  );
}

/** The keys that work on the request shown, and only those. */
function QueueKeys(props: {
  readonly entry: NeedsYouEntry;
  readonly status: NeedsYouFocusStatus | null;
}) {
  const { entry, status } = props;
  const m = useMessages();
  const theme = useTheme();
  const bottomInset = useBottomInset();
  const canAnswer = useCanAnswer(entry);
  const canLink = useAtomValue(
    peerLinkEnvironment.answerRequest.permissionAtom(entry.environmentId),
  );
  const body = useAtomValue(needsYou.bodyAtom(entry));
  const links = Option.getOrNull(AsyncResult.value(body))?.kind === "link";
  const hints = needsYouKeyHints(
    entry,
    {
      status,
      body,
      canAnswer: canAnswer && (canLink || !links),
      sendKeys: SEND_ANSWER_KEYS,
    },
    m,
  );
  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 12,
        paddingLeft: PANE_INSET,
        paddingRight: PANE_INSET,
        paddingTop: 6,
        paddingBottom: Math.max(bottomInset, 6),
      }}
    >
      {hints.map(({ keys, does }) => (
        <View key={keys.join()} layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {keys.map((key) => (
            <View
              key={key}
              layout={{
                minWidth: 20,
                alignItems: "center",
                paddingLeft: 4,
                paddingRight: 4,
                borderWidth: 1,
              }}
              style={{
                background: theme.secondaryFill,
                borderColor: theme.borderSubtle,
                cornerRadius: 6,
              }}
            >
              <Text fontSize={12} color={theme.muted}>
                {key}
              </Text>
            </View>
          ))}
          <Text fontSize={12} color={theme.muted}>
            {does}
          </Text>
        </View>
      ))}
    </View>
  );
}
