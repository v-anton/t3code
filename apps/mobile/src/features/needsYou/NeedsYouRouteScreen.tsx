import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { createNeedsYouAnswers } from "@t3tools/client-runtime/state/needs-you-answers";
import {
  needsYouKeyHints,
  needsYouLabel,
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
import {
  StackActions,
  useIsFocused,
  useNavigation,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import { AccessibilityInfo, Keyboard, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { SEND_ANSWER_KEYS } from "../../lib/useAnswerPresses";
import { appAtomRegistry } from "../../state/atom-registry";
import { needsYou } from "../../state/needsYou";
import { peerLinkEnvironment } from "../../state/peerLinks";
import {
  type HardwareKeyboardCommand,
  useHardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands";
import { useDetailBesideList, WorkspaceListDetail } from "../layout/WorkspaceListDetail";
import { firstDetailBesideList } from "../layout/workspace/workspace-selection-store";
import { accessLabel } from "../threads/LinkRequestCard";
import { NeedsYouKindIcon, NeedsYouList, useNeedsYouAsks } from "./NeedsYouList";
import { NeedsYouRequest, type NeedsYouActions, useCanAnswer } from "./NeedsYouRequest";

/** `entry` names the request a link opens. */
export type NeedsYouParams = { readonly entry?: string } | undefined;

const NO_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [];

// iOS offers to save a masked field that leaves the window as a password, so a hidden card stays
// in it. Android would let the Tab key reach one that does.
const HIDDEN_CARD_CLASS = "ios:absolute ios:inset-x-0 ios:top-0 ios:opacity-0 android:hidden";

export function NeedsYouRouteScreen({ route: { params } }: StaticScreenProps<NeedsYouParams>) {
  const m = useMessages();
  const gt = useGT();
  const navigation = useNavigation();
  const topInset = useContentTopInset();
  // One request is always open beside the list, and none by itself over it.
  const beside = useDetailBesideList();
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

  const pick = (id: string | null) => send({ type: "focus", id, now: Date.now() });
  const showList = () => pick(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the queue lives outside React, and the window decides the room
  useLayoutEffect(
    () => send({ type: "picksFirst", picksFirst: beside, now: Date.now() }),
    [beside, send],
  );
  const opened = useRef(params);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a link that finds the page open only changes its route
  useEffect(() => {
    if (params === opened.current) return;
    opened.current = params;
    if (params?.entry !== undefined) send({ type: "focus", id: params.entry, now: Date.now() });
  }, [params, send]);

  const covers = !beside && focused !== null;
  const back = () => {
    if (covers) showList();
    else if (firstDetailBesideList(navigation)) return;
    else if (navigation.canGoBack()) navigation.goBack();
    else navigation.dispatch(StackActions.replace("Home"));
  };
  usePreventRemove(covers, ({ data: { action } }) => {
    if (action.type === "GO_BACK" || action.type === "POP") showList();
    else navigation.dispatch(action);
  });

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
      const { environmentId } = entry;
      navigation.dispatch(
        "runId" in entry
          ? StackActions.push("WorkflowRun", { environmentId, runId: entry.runId })
          : StackActions.push("Thread", { environmentId, threadId: entry.threadId }),
      );
    },
  };

  const onKey = (press: NeedsYouKeyPress) => {
    setUsesKeys(true);
    if (press.target === "text" && press.key === "Escape") return Keyboard.dismiss();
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
        return back();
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
  useHardwareKeyboardCommand(useIsFocused() ? "needsYouKey" : NO_COMMANDS, (_command, press) => {
    if (press) onKey(press);
  });

  const requestOf = (entry: NeedsYouEntry) => {
    const shown = entry.id === focused?.id;
    return (
      <View
        key={entry.id}
        pointerEvents={shown ? "auto" : "none"}
        accessibilityElementsHidden={!shown}
        importantForAccessibility={shown ? "auto" : "no-hide-descendants"}
        className={shown ? undefined : HIDDEN_CARD_CLASS}
      >
        <NeedsYouRequest
          entry={entry}
          session={session}
          status={shown ? status : null}
          armed={armed?.entry === entry ? armed.index : null}
          numbered={usesKeys}
          presses={presses}
          actions={actions}
        />
      </View>
    );
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={needsYouLabel(0, m)}
        onBack={back}
        backInSplitView={
          covers ? { accessibilityLabel: gt`Back`, icon: "chevron.left" } : undefined
        }
      />
      <ScreenContent surface="screen" avoidsKeyboard>
        <View className="flex-1" style={{ paddingTop: topInset }}>
          <WorkspaceListDetail
            beside={beside}
            detailOpen={focused !== null}
            list={
              <NeedsYouList
                session={session}
                readCards={new Set(kept.map((entry) => entry.id))}
                onPick={pick}
              />
            }
            detail={
              needsYouRows(session).length === 0 ? null : (
                <RequestPane entry={focused} gone={status === "gone"} onOpen={actions.open}>
                  {kept.map(requestOf)}
                  {focused === null || focused.kind === "card" ? null : requestOf(focused)}
                </RequestPane>
              )
            }
          />
          {usesKeys && focused !== null ? <QueueKeys entry={focused} status={status} /> : null}
        </View>
      </ScreenContent>
    </View>
  );
}

function RequestPane(props: {
  readonly entry: NeedsYouEntry | null;
  readonly gone: boolean;
  readonly onOpen: (entry: NeedsYouEntry) => void;
  readonly children: ReactNode;
}) {
  const { entry, onOpen } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={scroll}
      automaticallyAdjustKeyboardInsets
      contentInsetAdjustmentBehavior="never"
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="w-full max-w-[720px] gap-4 px-4 pt-3"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      {entry === null ? (
        <Text className="py-6 text-center text-foreground-muted">
          {gt`Pick a request to read it.`}
        </Text>
      ) : (
        <RequestHeading
          key={entry.id}
          entry={entry}
          gone={props.gone}
          onShow={() => scroll.current?.scrollTo({ y: 0, animated: false })}
          onOpen={() => onOpen(entry)}
        />
      )}
      {props.children}
    </ScrollView>
  );
}

/** Mounted once for each request, as two in a row can have the same title. */
function RequestHeading(props: {
  readonly entry: NeedsYouEntry;
  readonly gone: boolean;
  readonly onShow: () => void;
  readonly onOpen: () => void;
}) {
  const { entry } = props;
  const gt = useGT();
  const m = useMessages();
  const asks = useNeedsYouAsks(entry, entry.kind === "card");
  const parent = "parent" in entry ? entry.parent : null;
  const show = useEffectEvent(() => {
    props.onShow();
    AccessibilityInfo.announceForAccessibilityWithOptions(`${entry.title}, ${asks}`, {
      queue: true,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a request that opens starts at the top of the native scroll view and is read out, and typing ends with it
  useLayoutEffect(() => {
    show();
    return () => Keyboard.dismiss();
  }, []);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityHint={"runId" in entry ? gt`Open run` : gt`Open thread`}
      onPress={props.onOpen}
      className="min-h-12 gap-1 active:opacity-60"
    >
      <View className="flex-row items-center gap-2">
        <Text textRole="title" className="min-w-0 shrink font-t3-bold text-foreground">
          {entry.title}
        </Text>
        <SymbolView
          accessibilityElementsHidden
          importantForAccessibility="no"
          name="chevron.right"
          size={14}
          tintColorClassName="accent-chevron"
        />
      </View>
      <View className="flex-row items-start gap-2">
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="pt-0.5"
        >
          <NeedsYouKindIcon kind={entry.kind} />
        </View>
        <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
          {props.gone ? noLongerWaitsMessage(m) : asks}
          {parent === null ? "" : ` · ${needsYouRelation(parent, m)}`}
          {entry.since === null ? null : (
            <>
              {" · "}
              <RelativeTime timestamp={entry.since} />
            </>
          )}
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
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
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
      accessibilityLabel={gt`Keyboard shortcuts`}
      className="flex-row flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-4 pt-1.5"
      style={{ paddingBottom: Math.max(insets.bottom, 6) }}
    >
      {hints.map(({ keys, does }) => (
        <View key={keys.join()} className="flex-row items-center gap-1">
          {keys.map((key) => (
            <View
              key={key}
              className="min-w-5 items-center rounded-md border border-border-subtle bg-secondary px-1"
            >
              <Text className="text-xs text-foreground-muted">{key}</Text>
            </View>
          ))}
          <Text className="text-xs text-foreground-muted">{does}</Text>
        </View>
      ))}
    </View>
  );
}
