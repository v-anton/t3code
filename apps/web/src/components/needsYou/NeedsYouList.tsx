import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NeedsYouEntry, NeedsYouSection } from "@t3tools/client-runtime/state/needs-you";
import {
  NEEDS_YOU_SECTION_TITLES,
  needsYouAsks,
  needsYouRelation,
  noLongerWaitsMessage,
} from "@t3tools/client-runtime/state/needs-you-copy";
import {
  needsYouFocusStatus,
  type NeedsYouSession,
} from "@t3tools/client-runtime/state/needs-you-session";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  CirclePauseIcon,
  HourglassIcon,
  KeyRoundIcon,
  MessageCircleQuestionIcon,
  MessageSquareIcon,
  ShieldIcon,
  WorkflowIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode, type Ref } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useEnvironment } from "../../state/environments";
import { needsYou } from "../../state/needsYou";
import { Spinner } from "../ui/spinner";

const NOT_READ = Atom.make(AsyncResult.success(null));

const KIND_ICON = {
  approval: ShieldIcon,
  question: MessageCircleQuestionIcon,
  card: KeyRoundIcon,
  action: HourglassIcon,
  guest: MessageSquareIcon,
  "workflow-question": WorkflowIcon,
  "workflow-paused": CirclePauseIcon,
} satisfies Record<NeedsYouEntry["kind"], unknown>;

// The colours a thread's own row uses for the same waits.
const KIND_TONE = {
  approval: "text-amber-600 dark:text-amber-300/90",
  question: "text-indigo-600 dark:text-indigo-300/90",
  card: "text-indigo-600 dark:text-indigo-300/90",
  action: "text-indigo-600 dark:text-indigo-300/90",
  guest: "text-guest-foreground",
  "workflow-question": "text-warning-foreground",
  "workflow-paused": "text-destructive-foreground",
} satisfies Record<NeedsYouEntry["kind"], string>;

export function NeedsYouKindIcon({ kind }: { readonly kind: NeedsYouEntry["kind"] }) {
  const Icon = KIND_ICON[kind];
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", KIND_TONE[kind])} />;
}

/** What an entry asks. A card says which kind it is once it was read. */
export function NeedsYouAsks({
  entry,
  read,
}: {
  readonly entry: NeedsYouEntry;
  readonly read: boolean;
}) {
  const m = useMessages();
  const body = useAtomValue(read ? needsYou.bodyAtom(entry) : NOT_READ);
  const kind = Option.getOrNull(AsyncResult.value(body))?.kind;
  return needsYouAsks(entry, kind === "secret" || kind === "link" ? kind : null, m);
}

/** The machine an entry waits on and, while this client cannot reach it, how that stands. */
function MachineLine({
  environmentId,
  project,
  away,
}: {
  readonly environmentId: EnvironmentId;
  readonly project: string | null;
  readonly away: boolean;
}) {
  const m = useMessages();
  const environment = useEnvironment(environmentId);
  const words = [
    project,
    environment?.label,
    away && environment !== null ? connectionStatusText(environment.connection, m) : null,
  ].filter((word) => word);
  return words.length === 0 ? null : (
    <span dir="auto" className="truncate text-xs text-muted-foreground">
      {words.join(" · ")}
    </span>
  );
}

// A run's question is named by its author, and white space would split the id in two.
const rowId = (id: string) => `needs-you:${encodeURIComponent(id)}`;

/**
 * Keeps the focused row where it is on screen while rows come and go above it. Where the list has
 * nothing more to scroll, room under its end makes up for it until the user moves.
 */
function useHeldRow(focusedId: string | null) {
  const scroller = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const held = useRef<{ readonly id: string; readonly top: number } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list to where its rows were measured before they changed
  useLayoutEffect(() => {
    const row = focusedId === null ? null : document.getElementById(rowId(focusedId));
    if (scroller.current === null || room.current === null) return;
    if (focusedId === null || row === null || row.offsetParent === null) {
      held.current = null;
      return;
    }
    if (held.current?.id !== focusedId) {
      room.current.style.height = "0px";
      row.scrollIntoView({ block: "nearest" });
    } else if (row.offsetTop !== held.current.top) {
      const wanted = scroller.current.scrollTop + row.offsetTop - held.current.top;
      const missing = wanted + scroller.current.clientHeight - scroller.current.scrollHeight;
      if (missing > 0) room.current.style.height = `${room.current.offsetHeight + missing}px`;
      scroller.current.scrollTop = wanted;
    }
    held.current = { id: focusedId, top: row.offsetTop };
  });
  return { scroller, room };
}

export function NeedsYouList({
  ref,
  session,
  rows,
  readCards,
  projectTitles,
  showMachine,
  onPick,
  children,
}: {
  readonly ref: Ref<HTMLDivElement>;
  readonly session: NeedsYouSession;
  readonly rows: ReadonlyArray<NeedsYouEntry>;
  /** The cards that were opened, by id. Asking what the others want would load them. */
  readonly readCards: ReadonlySet<string>;
  /** Null where one project says nothing. */
  readonly projectTitles: ReadonlyMap<string, string> | null;
  readonly showMachine: boolean;
  readonly onPick: (id: string) => void;
  /** What the list cannot show as rows. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const focusedId = session.focused?.id ?? null;
  const { scroller, room } = useHeldRow(focusedId);
  const sections = new Map<NeedsYouSection, NeedsYouEntry[]>();
  for (const entry of rows) {
    const section = sections.get(entry.section);
    if (section === undefined) sections.set(entry.section, [entry]);
    else section.push(entry);
  }
  return (
    <div
      ref={scroller}
      className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
    >
      <div
        ref={ref}
        role="listbox"
        tabIndex={0}
        data-workspace-focus-default
        aria-label={gt({ context: "the list of everything that waits on the user" })`Needs you`}
        aria-activedescendant={focusedId === null ? undefined : rowId(focusedId)}
        className="group/list outline-none"
      >
        {[...sections].map(([section, entries]) => (
          <div key={section} role="group" aria-labelledby={`needs-you-section:${section}`}>
            <div
              id={`needs-you-section:${section}`}
              className="sticky top-0 z-1 flex items-center gap-2 bg-background px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground"
            >
              {m(NEEDS_YOU_SECTION_TITLES[section])}
              <span aria-hidden className="tabular-nums">
                {entries.length}
              </span>
            </div>
            {entries.map((entry) => {
              const focused = entry.id === focusedId;
              const gone = focused && needsYouFocusStatus(session) === "gone";
              const failed = !gone && session.errors.has(entry.id);
              const project =
                projectTitles !== null && "projectId" in entry
                  ? (projectTitles.get(`${entry.environmentId}:${entry.projectId}`) ?? null)
                  : null;
              const away = entry.section === "unreachable";
              const relation =
                "parent" in entry && entry.parent !== null
                  ? needsYouRelation(entry.parent, m)
                  : null;
              return (
                <div
                  key={entry.id}
                  id={rowId(entry.id)}
                  role="option"
                  aria-selected={focused}
                  className={cn(
                    "flex scroll-mt-8 cursor-pointer items-start gap-2 border-l-2 py-2 pr-3 pl-2.5 text-sm",
                    focused
                      ? "border-l-primary bg-accent group-focus-visible/list:ring-1 group-focus-visible/list:ring-ring group-focus-visible/list:ring-inset forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                      : "border-l-transparent hover:bg-accent/50",
                  )}
                  onClick={() => onPick(entry.id)}
                >
                  <span className="grid h-5 place-items-center">
                    {session.sending.has(entry.id) ? (
                      <Spinner role="img" aria-label={gt`Sending…`} className="size-3.5" />
                    ) : failed ? (
                      <CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />
                    ) : (
                      <NeedsYouKindIcon kind={entry.kind} />
                    )}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-baseline gap-2">
                      <span dir="auto" className="min-w-0 flex-1 truncate font-medium">
                        {entry.title}
                      </span>
                      {entry.since === null ? null : (
                        <span className="shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                          {formatRelativeTimeLabel(entry.since, m, nowMs)}
                        </span>
                      )}
                    </span>
                    <span dir="auto" className="truncate text-xs text-muted-foreground">
                      {gone ? (
                        noLongerWaitsMessage(m)
                      ) : failed ? (
                        <span className="text-destructive-foreground">{gt`Not answered`}</span>
                      ) : (
                        <span className={KIND_TONE[entry.kind]}>
                          <NeedsYouAsks entry={entry} read={readCards.has(entry.id)} />
                        </span>
                      )}
                      {relation === null ? null : ` · ${relation}`}
                    </span>
                    {project === null && !showMachine && !away ? null : showMachine || away ? (
                      <MachineLine
                        environmentId={entry.environmentId}
                        project={project}
                        away={away}
                      />
                    ) : (
                      <span dir="auto" className="truncate text-xs text-muted-foreground">
                        {project}
                      </span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {children}
      <div ref={room} aria-hidden />
    </div>
  );
}
