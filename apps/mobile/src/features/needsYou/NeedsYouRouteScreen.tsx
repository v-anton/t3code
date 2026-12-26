import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { createNeedsYouAnswers } from "@t3tools/client-runtime/state/needs-you-answers";
import { needsYouLabel, needsYouRelation } from "@t3tools/client-runtime/state/needs-you-copy";
import {
  createNeedsYouSessionAtom,
  needsYouFocusStatus,
  needsYouOpenCards,
  needsYouRows,
} from "@t3tools/client-runtime/state/needs-you-session";
import type { RequestAnswerPresses } from "@t3tools/client-runtime/state/request-answer-host";
import {
  StackActions,
  useNavigation,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import {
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
import { appAtomRegistry } from "../../state/atom-registry";
import { needsYou } from "../../state/needsYou";
import { WorkspaceListDetail } from "../layout/WorkspaceListDetail";
import { accessLabel } from "../threads/LinkRequestCard";
import { NeedsYouKindIcon, NeedsYouList, useNeedsYouAsks } from "./NeedsYouList";
import { NeedsYouRequest, type NeedsYouActions } from "./NeedsYouRequest";

/** `entry` names the request a link opens. */
export type NeedsYouParams = { readonly entry?: string } | undefined;

// iOS offers to save a masked field that leaves the window as a password, so a hidden card stays
// in it. Android would let the Tab key reach one that does.
const HIDDEN_CARD_CLASS = "ios:absolute ios:inset-x-0 ios:top-0 ios:opacity-0 android:hidden";

export function NeedsYouRouteScreen({ route }: StaticScreenProps<NeedsYouParams>) {
  const m = useMessages();
  const navigation = useNavigation();
  const topInset = useContentTopInset();
  const [sessionAtom] = useState(() =>
    createNeedsYouSessionAtom(needsYou, {
      picksFirst: false,
      linked: route.params?.entry ?? null,
    }),
  );
  const session = useAtomValue(sessionAtom);
  const send = useAtomSet(sessionAtom);
  const [answers] = useState(() => createNeedsYouAnswers(appAtomRegistry, needsYou, sessionAtom));
  const presses = useRef<RequestAnswerPresses | null>(null);

  // One request is always open beside the list, and none by itself over it.
  const { focused, picksFirst: beside } = session;
  const status = needsYouFocusStatus(session);

  // What is typed in a secret or link card is nowhere else, so a card looked at stays as long as
  // it waits.
  const [cards, setCards] = useState<ReadonlyArray<NeedsYouEntry>>([]);
  const kept = needsYouOpenCards(session, cards);
  if (kept !== cards) setCards(kept);

  const showList = () => send({ type: "focus", id: null, now: Date.now() });
  const covers = !beside && focused !== null;
  usePreventRemove(covers, ({ data: { action } }) => {
    if (action.type === "GO_BACK" || action.type === "POP") showList();
    else navigation.dispatch(action);
  });

  const actions: NeedsYouActions = {
    begin: answers.begin,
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
          armed={null}
          numbered={false}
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
        onBack={() => {
          if (covers) showList();
          else if (navigation.canGoBack()) navigation.goBack();
          else navigation.dispatch(StackActions.replace("Home"));
        }}
      />
      <ScreenContent surface="screen" avoidsKeyboard>
        <View className="flex-1" style={{ paddingTop: topInset }}>
          <WorkspaceListDetail
            beside={beside}
            onBesideChange={(picksFirst) =>
              send({ type: "picksFirst", picksFirst, now: Date.now() })
            }
            detailOpen={focused !== null}
            list={
              <NeedsYouList
                session={session}
                readCards={new Set(kept.map((entry) => entry.id))}
                onPick={(id) => send({ type: "focus", id, now: Date.now() })}
              />
            }
            detail={
              needsYouRows(session).length === 0 ? null : (
                <RequestPane entry={focused} onOpen={actions.open}>
                  {kept.map(requestOf)}
                  {focused === null || focused.kind === "card" ? null : requestOf(focused)}
                </RequestPane>
              )
            }
          />
        </View>
      </ScreenContent>
    </View>
  );
}

/** The open request under its title, read from its top. */
function RequestPane(props: {
  readonly entry: NeedsYouEntry | null;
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
        <SymbolView name="chevron.right" size={14} tintColorClassName="accent-chevron" />
      </View>
      <View className="flex-row items-start gap-2">
        <View className="pt-0.5">
          <NeedsYouKindIcon kind={entry.kind} />
        </View>
        <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
          {asks}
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
