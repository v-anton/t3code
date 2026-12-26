import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { linkRequestDisplay } from "@t3tools/client-runtime/link-request";
import type { NeedsYouEntry } from "@t3tools/client-runtime/state/needs-you";
import { needsYouRelation } from "@t3tools/client-runtime/state/needs-you-copy";
import {
  createNeedsYouSessionAtom,
  type NeedsYouEvent,
  type NeedsYouSession,
  needsYouFocusStatus,
  needsYouKeyAction,
  needsYouNotResumable,
  needsYouRows,
  needsYouTakesAnswer,
} from "@t3tools/client-runtime/state/needs-you-session";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { Link, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, InboxIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState, type Ref } from "react";
import { flushSync } from "react-dom";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { useStableCallback } from "../../hooks/useStableCallback";
import { isEditableFocused } from "../../lib/editableFocus";
import { observeResize } from "../../lib/observeResize";
import { scrollReading } from "../../lib/scrollReading";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { latinLetterKey } from "../../lib/surfaceShortcutKey";
import { cn, isMacPlatform } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useRightPanelStore } from "../../rightPanelStore";
import { hasCommandForKeyDown, registerCommands } from "../../shortcuts/dispatcher";
import { readThreadShell, useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { needsYou } from "../../state/needsYou";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { KeyHint } from "../KeyHint";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Button, InlineButton } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { RelativeLabel } from "../workflows/WorkflowRunFeed";
import { toggleWorkflowPaneTab } from "../workflows/workflowPane.logic";
import { NeedsYouAsks, NeedsYouKindIcon, NeedsYouList } from "./NeedsYouList";
import { type NeedsYouActions, NeedsYouRequest, useCanAnswer } from "./NeedsYouRequest";
import { isNeedsYouPath, readNeedsYouSearch } from "./openNeedsYou";

/** Below this the request opens over the list. */
const BESIDE_MIN_WIDTH = 720;
/** Safari takes 100 address changes in 30 seconds, and a held key passes many entries. */
const ADDRESS_REST_MS = 400;
const SKELETON_ROWS = [0, 1, 2, 3];
/** The keys that scroll the request; the arrows move through the list instead. */
const READING_KEYS = new Set(["PageUp", "PageDown", " ", "Home", "End"]);

/** What a key would type into or change, so it is not one of the queue's. */
const TAKES_KEYS =
  "[role=radio],[role=slider],[role=combobox],[role=spinbutton],[role=tab],[role=menuitem]";
const PRESSED_BY_KEYS = "button,a[href],summary,[role=button],[role=checkbox],[role=switch]";
const HAS_OWN_KEYS =
  '[role=dialog],[role=alertdialog],[role=menu],[data-slot$="-popup"],[data-keybinding-capture]';

/** Keeps the shown request in the address, so Back, a reload and a link find it again. */
function useAddress(
  session: NeedsYouSession,
  linked: string | undefined,
  onTravel: (id: string | null) => void,
) {
  const router = useRouter();
  const navigate = useNavigate();
  const shown = session.focused?.id;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the address follows the focus once it rests
  useEffect(() => {
    if (session.linked !== null || shown === linked) return;
    const timer = setTimeout(
      () =>
        void navigate({
          to: "/needs-you",
          search: shown === undefined ? {} : { entry: shown },
          replace: true,
        }),
      ADDRESS_REST_MS,
    );
    return () => clearTimeout(timer);
  }, [shown, linked, session.linked, navigate]);

  const travel = useEffectEvent(onTravel);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the browser's Back and Forward are heard from the history
  useEffect(
    () =>
      router.history.subscribe(({ location, action }) => {
        if (action.type === "PUSH" || action.type === "REPLACE") return;
        if (!isNeedsYouPath(location.pathname)) return;
        travel(readNeedsYouSearch(router.options.parseSearch(location.search)).entry ?? null);
      }),
    [router],
  );
}

export function NeedsYouPage() {
  const gt = useGT();
  const m = useMessages();
  const { entry: linked } = useSearch({ from: "/_chat/needs-you" });
  const router = useRouter();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const registry = useContext(RegistryContext);
  const [sessionAtom] = useState(() =>
    createNeedsYouSessionAtom(needsYou, { picksFirst: false, linked: linked ?? null }),
  );
  const session = useAtomValue(sessionAtom);
  const send = useAtomSet(sessionAtom);
  const readLinkCard = useAtomCommand(needsYou.readLinkCard, { reportFailure: false });

  const [wide, setWide] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const request = useRef<HTMLElement>(null);
  const requestScroll = useRef<HTMLDivElement>(null);
  // Where in the history the list was when a request opened over it, for the way back.
  const openedFrom = useRef<number | null>(null);
  const retries = useRef(new Map<string, () => void>());
  // Held with the entry as it was read: one that asks something else has nothing picked.
  const [armed, setArmed] = useState<{ readonly entry: NeedsYouEntry; readonly index: number }>();

  const rows = needsYouRows(session);
  const { focused } = session;
  const status = needsYouFocusStatus(session);
  const showsList = wide || focused === null;

  // What is typed in a secret or link card is nowhere else, so a card looked at stays as long as
  // it waits.
  const [cards, setCards] = useState<ReadonlyArray<NeedsYouEntry>>([]);
  const kept = rows.filter(
    (entry) =>
      entry.kind === "card" &&
      (entry.id === focused?.id || cards.some((card) => card.id === entry.id)),
  );
  if (kept.length !== cards.length || kept.some((card, index) => card !== cards[index])) {
    setCards(kept);
  }

  const watchWidth = useStableCallback((element: HTMLElement | null) => {
    if (element === null) return;
    const measure = () => {
      const beside = element.clientWidth >= BESIDE_MIN_WIDTH;
      setWide(beside);
      send({ type: "picksFirst", picksFirst: beside, now: Date.now() });
    };
    measure();
    return observeResize(element, measure);
  });

  const focusQueue = () =>
    (list.current?.checkVisibility() ? list.current : request.current)?.focus({
      preventScroll: true,
    });
  /** Shows another entry, read from its top, with the focus where the queue's keys work. */
  const show = (change: () => void) => {
    flushSync(change);
    focusQueue();
    requestScroll.current?.scrollTo({ top: 0 });
  };
  const go = (event: NeedsYouEvent) => {
    const overList = !wide && focused === null;
    show(() => send(event));
    const opened = registry.get(sessionAtom).focused;
    if (!overList || opened === null) return;
    openedFrom.current = router.state.location.state.__TSR_index;
    void navigate({ to: "/needs-you", search: { entry: opened.id } });
  };
  useAddress(session, linked, (id) => show(() => send({ type: "focus", id })));

  const back = () => {
    if (wide || focused === null) return void navigateToMainApp();
    const from = openedFrom.current;
    openedFrom.current = null;
    if (from !== null && router.state.location.state.__TSR_index === from + 1) {
      return router.history.back();
    }
    go({ type: "focus", id: null });
  };

  /** Leaves for `open`, with the address naming the entry for the way back. */
  const leave = (entry: NeedsYouEntry, open: () => Promise<void>) =>
    void navigate({ to: "/needs-you", search: { entry: entry.id }, replace: true }).then(open);
  const openThread = (ref: ScopedThreadRef) =>
    navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref), false)),
    });

  const readBody = (entry: NeedsYouEntry) =>
    Option.getOrNull(AsyncResult.value(registry.get(needsYou.bodyAtom(entry))));

  /** A machine that refused the link says so only in the card: the answer itself went through. */
  const linkFailure = async (entry: NeedsYouEntry) => {
    const body = readBody(entry);
    if (body?.kind !== "link") return null;
    const { id, threadId } = body.item;
    const card = await readLinkCard({
      environmentId: entry.environmentId,
      input: { id, threadId },
    });
    if (card._tag === "Failure" || card.value?.linkStatus !== "failed") return null;
    const access = (kind: AuthMcpClientAccess) => m(accessConfig[kind].label);
    const display = linkRequestDisplay(card.value, "local", access, m);
    return display.kind === "answered" ? display.label : null;
  };

  const actions: NeedsYouActions = {
    begin: (entry, retry) => {
      const current = registry.get(sessionAtom);
      if (current.focused?.id !== entry.id) return false;
      if (!needsYouTakesAnswer(current, readBody(entry), Date.now())) return false;
      if (retry) retries.current.set(entry.id, retry);
      // The button that sent it turns inactive, which would drop the focus.
      if (document.activeElement?.closest("button") && request.current?.matches(":focus-within")) {
        focusQueue();
      }
      setArmed(undefined);
      send({ type: "sending", id: entry.id });
      return true;
    },
    settle: async (entry, failure) => {
      const { id } = entry;
      const error = failure ?? (await linkFailure(entry));
      const now = Date.now();
      if (error !== null) return send({ type: "failed", id, error, now });
      const answered = () => send({ type: "answered", id, now });
      // Someone who went on to another request keeps their place in it.
      if (registry.get(sessionAtom).focused?.id === id) show(answered);
      else answered();
      // Without a date from the server, nothing else says that other messages took their place.
      if (entry.kind === "guest" && entry.since === null) {
        registry.refresh(needsYou.bodyAtom(entry));
      }
    },
    retry: (entry) => retries.current.get(entry.id)?.(),
    typed: (entry, text) => send({ type: "typed", id: entry.id, text }),
    next: () => go({ type: "next", now: Date.now() }),
    open: (entry) =>
      leave(entry, () =>
        "runId" in entry
          ? navigate({ to: "/workflows", search: { env: entry.environmentId, run: entry.runId } })
          : openThread(scopeThreadRef(entry.environmentId, entry.threadId)),
      ),
    openFile: (entry, attachment) => {
      if (!("threadId" in entry)) return;
      const ref = scopeThreadRef(entry.environmentId, entry.threadId);
      useRightPanelStore.getState().openAttachment(ref, attachment);
      leave(entry, () => openThread(ref));
    },
    openAgent: (entry, thread) => {
      if (!("runId" in entry)) return;
      const pane = {
        thread: thread.threadId,
        ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
      };
      leave(entry, () =>
        navigate({
          to: "/workflows",
          search: {
            env: entry.environmentId,
            run: entry.runId,
            ...toggleWorkflowPaneTab({}, pane),
          },
        }),
      );
    },
  };

  const press = (action: "send" | "allow" | "decline") =>
    request.current
      ?.querySelector<HTMLElement>(`[data-shown-request] [data-answer="${action}"]`)
      ?.click();

  const pressOption = (index: number) => {
    const shown = request.current?.querySelector("[data-shown-request]");
    shown?.querySelectorAll<HTMLElement>("[data-answer-option]")[index]?.click();
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent): boolean => {
    const { target } = event;
    if (event.defaultPrevented || event.isComposing || isCommandPaletteOpen()) return false;
    if (!(target instanceof Element) || target.closest(HAS_OWN_KEYS)) return false;
    if (target !== document.body && !target.closest('[data-workspace-area="needs-you"]')) {
      return false;
    }
    const text = isEditableFocused(target) || target.closest(TAKES_KEYS) !== null;
    const control = target.closest(PRESSED_BY_KEYS) !== null;
    const { metaKey, ctrlKey, altKey, shiftKey } = event;
    const plain = !metaKey && !ctrlKey && !altKey && !shiftKey;
    // Typing ends with Esc, which leaves the text and gives the queue its keys back.
    if (text && plain && event.key === "Escape") {
      event.preventDefault();
      focusQueue();
      return true;
    }
    if (plain && !text) {
      if (hasCommandForKeyDown(event)) return false;
      const scrolls = READING_KEYS.has(event.key) && !(control && event.key === " ");
      if (scrolls && requestScroll.current && scrollReading(requestScroll.current, event)) {
        event.preventDefault();
        return true;
      }
    }
    const mod = isMacPlatform(navigator.platform) ? metaKey && !ctrlKey : ctrlKey && !metaKey;
    const current = registry.get(sessionAtom);
    const entry = current.focused;
    const action = needsYouKeyAction(
      current,
      {
        key: latinLetterKey(event),
        modifier: plain ? "none" : mod && !altKey && !shiftKey ? "mod" : "other",
        repeat: event.repeat,
        target: text ? "text" : control ? "control" : "queue",
      },
      entry && readBody(entry),
      Date.now(),
    );
    if (action === null) return false;
    event.preventDefault();
    switch (action.type) {
      case "move":
        go(action);
        break;
      case "next":
        actions.next();
        break;
      case "back":
        back();
        break;
      case "open":
        if (entry !== null) actions.open(entry);
        break;
      case "send":
      case "allow":
      case "decline":
        press(action.type);
        break;
      case "option":
        // A press on a workflow's choice sends it at once, so a number only picks it.
        if (entry?.kind === "workflow-question") setArmed({ entry, index: action.index });
        else pressOption(action.index);
    }
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the queue's keys work wherever focus is on the page
  useEffect(() => registerCommands({}, { onKeyDown: (event) => onKeyDown(event) }), []);

  const requestOf = (entry: NeedsYouEntry) => {
    const shown = entry.id === focused?.id;
    return (
      <div
        key={entry.id}
        hidden={!shown}
        className={cn("max-w-3xl flex-col gap-4 px-4 py-4", shown && "flex")}
        {...(shown ? { "data-shown-request": "" } : {})}
      >
        <NeedsYouRequest
          entry={entry}
          session={session}
          status={shown ? status : null}
          armed={armed?.entry === entry ? armed.index : null}
          actions={actions}
        />
      </div>
    );
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("needs-you", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Needs you breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="the list of everything that waits on the user">Needs you</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div ref={watchWidth} className="flex min-h-0 min-w-0 flex-1">
          <div
            className={cn(
              "min-h-0 min-w-0 flex-col",
              showsList ? "flex" : "hidden",
              wide && rows.length > 0 ? "w-[clamp(18rem,36%,26rem)] shrink-0 border-r" : "flex-1",
            )}
          >
            <NeedsYouQueue
              ref={list}
              session={session}
              readCards={new Set(kept.map((entry) => entry.id))}
              onPick={(id) => go({ type: "focus", id })}
            />
          </div>
          {focused === null ? (
            wide && rows.length > 0 ? (
              <div className="grid min-w-0 flex-1 place-items-center p-6 text-sm text-muted-foreground">
                <T>Pick a request to read it.</T>
              </div>
            ) : null
          ) : (
            <section
              ref={request}
              tabIndex={-1}
              data-workspace-focus-default={showsList ? undefined : ""}
              aria-labelledby="needs-you-request"
              className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
            >
              <header className="flex shrink-0 items-start gap-2 border-b px-4 py-2.5">
                {wide ? null : (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Back to the list`}
                    onClick={back}
                  >
                    <ArrowLeftIcon />
                  </Button>
                )}
                <div className="min-w-0 flex-1">
                  <h2 id="needs-you-request" className="text-sm leading-5 font-semibold">
                    <button
                      type="button"
                      dir="auto"
                      className="max-w-full cursor-pointer text-start wrap-anywhere underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => actions.open(focused)}
                    >
                      {focused.title}
                    </button>
                  </h2>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <NeedsYouKindIcon kind={focused.kind} />
                      <NeedsYouAsks entry={focused} read={focused.kind === "card"} />
                    </span>
                    {"parent" in focused && focused.parent !== null ? (
                      <span dir="auto">· {needsYouRelation(focused.parent, m)}</span>
                    ) : null}
                    {focused.since === null ? null : (
                      <span>
                        · <RelativeLabel value={focused.since} />
                      </span>
                    )}
                  </p>
                </div>
              </header>
              <div
                ref={requestScroll}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
              >
                {kept.map(requestOf)}
                {focused.kind === "card" ? null : requestOf(focused)}
              </div>
              <QueueKeys entry={focused} open={status === "open"} />
            </section>
          )}
        </div>
      </div>
      {/* With the list out of sight nothing else says that another request took this one's place. */}
      <p aria-live="polite" className="sr-only">
        {showsList ? null : focused?.title}
      </p>
    </SidebarInset>
  );
}

/** The list with what it cannot show as rows: nothing yet, nothing at all, and what is missing. */
function NeedsYouQueue({
  ref,
  session,
  readCards,
  onPick,
}: {
  readonly ref: Ref<HTMLDivElement>;
  readonly session: NeedsYouSession;
  readonly readCards: ReadonlySet<string>;
  readonly onPick: (id: string) => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const loading = useAtomValue(needsYou.loadingAtom);
  const failed = useAtomValue(needsYou.failedWorkflowsAtom);
  const unlisted = useAtomValue(needsYou.unlistedAtom);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const rows = needsYouRows(session);
  const missing = failed.length > 0 || unlisted > 0;
  if (rows.length === 0 && !missing) {
    return loading ? (
      <div role="status" aria-label={gt`Loading`} className="flex flex-col gap-4 p-4">
        {SKELETON_ROWS.map((row) => (
          <div key={row} className="flex flex-col gap-2">
            <Skeleton className="h-3.5 w-3/5" />
            <Skeleton className="h-3 w-2/5" />
          </div>
        ))}
      </div>
    ) : (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <InboxIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>Nothing needs you</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Approvals, questions, paused workflows and guest messages show up here.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  const machines = failed
    .map((id) => environments.find((candidate) => candidate.environmentId === id)?.label ?? id)
    .join(", ");
  return (
    <NeedsYouList
      ref={ref}
      rows={rows}
      focusedId={session.focused?.id ?? null}
      sending={session.sending}
      errors={session.errors}
      readCards={readCards}
      projectTitles={
        projects.length > 1
          ? new Map(projects.map((each) => [`${each.environmentId}:${each.id}`, each.title]))
          : null
      }
      showMachine={environments.length > 1}
      onPick={onPick}
    >
      {missing ? (
        <div className="flex flex-col items-start gap-2 px-3 py-3 text-xs text-muted-foreground">
          {failed.length === 0 ? null : (
            <p>
              {gt`Could not list the workflows on ${{ machines }}.`}{" "}
              <InlineButton onClick={() => needsYou.retryWorkflows(registry)}>
                <T>Try again</T>
              </InlineButton>
            </p>
          )}
          {unlisted === 0 ? null : (
            <Link
              to="/workflows"
              search={{ view: "queue" }}
              className="underline underline-offset-2 hover:text-foreground"
            >
              {gt`${plural(
                { count: unlisted },
                {
                  one: part`${{ count: unlisted }} more on the Workflows page`,
                  other: part`${{ count: unlisted }} more on the Workflows page`,
                },
              )}`}
            </Link>
          )}
        </div>
      ) : null}
    </NeedsYouList>
  );
}

/** The keys that work on the request shown, and only those. */
function QueueKeys({ entry, open }: { readonly entry: NeedsYouEntry; readonly open: boolean }) {
  const gt = useGT();
  const { kind } = entry;
  const result = useAtomValue(needsYou.bodyAtom(entry));
  const body = Option.getOrNull(AsyncResult.value(result));
  const canAnswer = useCanAnswer(entry);
  // While the request is on its way its keys show already, so they do not flash at every move.
  const answers =
    open &&
    canAnswer &&
    !needsYouNotResumable(body) &&
    !(AsyncResult.isFailure(result) && body === null);
  const asks = kind === "question" || kind === "workflow-question";
  const picks =
    asks &&
    (body?.kind !== "question" ||
      body.question.questions.some((question) => question.options.length > 0));
  const offers = (decision: ProviderApprovalDecision) =>
    body?.kind !== "approval" ||
    body.approval.options === undefined ||
    body.approval.options.some((option) => option.decision === decision && !option.warning);
  const allow =
    kind === "approval" && offers("accept")
      ? gt`approve`
      : kind === "workflow-paused" && !entry.run.retired
        ? gt`resume`
        : kind === "guest"
          ? gt`send the first message`
          : body?.kind === "link"
            ? gt`choose the access`
            : null;
  const decline =
    (kind === "approval" && offers("decline")) || kind === "card"
      ? gt`decline`
      : kind === "workflow-paused"
        ? gt`cancel the run`
        : kind === "guest"
          ? gt`dismiss it`
          : null;
  return (
    <footer
      aria-label={gt`Keyboard shortcuts`}
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t px-4 py-1.5 text-xs text-muted-foreground pointer-coarse:hidden"
    >
      <KeyHint keys={["J", "K"]}>
        <T>move</T>
      </KeyHint>
      {answers ? (
        <>
          {picks ? (
            <KeyHint keys={["1–9"]}>
              <T context="verb, choose an answer">pick</T>
            </KeyHint>
          ) : null}
          {allow === null ? null : <KeyHint keys={["A"]}>{allow}</KeyHint>}
          {decline === null ? null : <KeyHint keys={["D"]}>{decline}</KeyHint>}
          {asks || body?.kind === "secret" ? (
            <KeyHint keys={[isMacPlatform(navigator.platform) ? "⌘ Enter" : "Ctrl Enter"]}>
              <T context="verb, send the answer">send</T>
            </KeyHint>
          ) : null}
        </>
      ) : null}
      <KeyHint keys={["Enter"]}>{"runId" in entry ? <T>open run</T> : <T>open thread</T>}</KeyHint>
      <KeyHint keys={["Esc"]}>
        <T context="verb, go back">back</T>
      </KeyHint>
    </footer>
  );
}
