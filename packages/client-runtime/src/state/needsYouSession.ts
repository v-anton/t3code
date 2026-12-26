import { guestMessagesSince, pendingGuestMessageCount } from "@t3tools/contracts/guestShare";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { nextFocusKey, stepFocusKey } from "../listFocus.ts";
import { readWorkflowQuestion } from "../workflows.ts";
import { arrayElementsEqual } from "./entities.ts";
import { compareNeedsYouEntries, type NeedsYouBody, type NeedsYouEntry } from "./needsYou.ts";

/**
 * How long answers are ignored once focus moves by itself or a request comes on screen. A second
 * press lands within this time on a request nobody has read yet.
 */
const NEEDS_YOU_SETTLE_MS = 500;

/** One opening of the queue: where the focus is, and what became of each answer. */
export interface NeedsYouSession {
  /** The entries as last listed, answered ones included. */
  readonly listed: ReadonlyArray<NeedsYouEntry>;
  /** As last listed, so it stays readable once it is no longer waiting. */
  readonly focused: NeedsYouEntry | null;
  /** Whether an entry takes the focus when nothing has it. A phone's list leaves that to a tap. */
  readonly picksFirst: boolean;
  /** The entry a link named, while the lists that may hold it are still read. */
  readonly linked: string | null;
  /** The user went back to the list, so nothing takes the focus until they choose or move. */
  readonly wentBack: boolean;
  /** Answers on their way, by id, each with the entry as it was answered. */
  readonly sending: ReadonlyMap<string, NeedsYouEntry>;
  /** Answers that landed, in the same form, for as long as the list still shows that entry. */
  readonly answered: ReadonlyMap<string, NeedsYouEntry>;
  /** Why the last answer to an entry failed, until the next try. */
  readonly errors: ReadonlyMap<string, string>;
  /** What the user typed, by entry. The apps drop a request's draft once the request is over. */
  readonly typed: ReadonlyMap<string, string>;
  /** The focus counts as rested from this moment, in epoch ms. See `needsYouAnswersFrom`. */
  readonly answersFrom: number;
}

export type NeedsYouEvent =
  | {
      readonly type: "listed";
      readonly entries: ReadonlyArray<NeedsYouEntry>;
      /** Whether more may still come, as `loadingAtom` says. */
      readonly loading: boolean;
      readonly now: number;
    }
  /** The room changed: with the request beside the list, one is always open. */
  | { readonly type: "picksFirst"; readonly picksFirst: boolean; readonly now: number }
  /** The user picked an entry, or null to go back to the list. */
  | { readonly type: "focus"; readonly id: string | null; readonly now: number }
  | { readonly type: "move"; readonly step: 1 | -1; readonly now: number }
  /** The entry in focus shows something new to read, such as its next question. */
  | { readonly type: "rest"; readonly now: number }
  /** Leave an entry that is no longer waiting. */
  | { readonly type: "next"; readonly now: number }
  | { readonly type: "sending"; readonly id: string }
  /** The answer landed. For a link card that is only once the card does not say it failed. */
  | { readonly type: "answered"; readonly id: string; readonly now: number }
  | {
      readonly type: "failed";
      readonly id: string;
      readonly error: string;
      readonly now: number;
    }
  | { readonly type: "typed"; readonly id: string; readonly text: string };

export const openNeedsYouSession = (options: {
  readonly picksFirst: boolean;
  readonly linked?: string | null;
}): NeedsYouSession => ({
  listed: [],
  focused: null,
  picksFirst: options.picksFirst,
  linked: options.linked ?? null,
  wentBack: false,
  sending: new Map(),
  answered: new Map(),
  errors: new Map(),
  typed: new Map(),
  answersFrom: 0,
});

const isListed = (session: NeedsYouSession, id: string) =>
  session.listed.some((entry) => entry.id === id);

/**
 * The list as shown: without what was answered here, and with the focused entry in its place. A
 * guest can have more messages, so that entry stays until the list drops it.
 */
export function needsYouRows(session: NeedsYouSession): ReadonlyArray<NeedsYouEntry> {
  const { listed, focused, answered } = session;
  const rows =
    answered.size === 0
      ? listed
      : listed.filter((entry) => entry.kind === "guest" || !answered.has(entry.id));
  return focused === null || rows.some((entry) => entry.id === focused.id)
    ? rows
    : [...rows, focused].sort(compareNeedsYouEntries);
}

/** `gone`: answered elsewhere, ended with its agent, or expired. It takes no answer any more. */
export type NeedsYouFocusStatus = "open" | "sending" | "gone" | "unreachable";

function statusOf(session: NeedsYouSession, entry: NeedsYouEntry): NeedsYouFocusStatus {
  if (session.sending.has(entry.id)) return "sending";
  if (!isListed(session, entry.id)) return "gone";
  return entry.section === "unreachable" ? "unreachable" : "open";
}

export const needsYouFocusStatus = (session: NeedsYouSession): NeedsYouFocusStatus | null =>
  session.focused && statusOf(session, session.focused);

/** Whether the focus may go to an entry by itself. */
const takesFocus = (session: NeedsYouSession, entry: NeedsYouEntry) =>
  statusOf(session, entry) === "open" && !session.answered.has(entry.id);

const without = <A>(held: ReadonlyMap<string, A>, id: string): ReadonlyMap<string, A> => {
  if (!held.has(id)) return held;
  const next = new Map(held);
  next.delete(id);
  return next;
};

const keeping = <A>(
  held: ReadonlyMap<string, A>,
  keep: (id: string, value: A) => boolean,
): ReadonlyMap<string, A> => {
  const next = new Map([...held].filter(([id, value]) => keep(id, value)));
  return next.size === held.size ? held : next;
};

/** What is on screen now has to be read before an answer to it counts. */
const rest = (session: NeedsYouSession, now: number): NeedsYouSession => ({
  ...session,
  answersFrom: Math.max(session.answersFrom, now + NEEDS_YOU_SETTLE_MS),
});

function focusOn(session: NeedsYouSession, id: string | null, now: number): NeedsYouSession {
  const focused = needsYouRows(session).find((entry) => entry.id === id) ?? null;
  const next = { ...session, focused, linked: null };
  return focused === null || focused.id === session.focused?.id ? next : rest(next, now);
}

/** Focus leaves `id` for the next entry that can be answered. */
function moveOn(session: NeedsYouSession, id: string, now: number): NeedsYouSession {
  const rows = needsYouRows(session);
  const open = new Set(
    rows.flatMap((entry) => (entry.id !== id && takesFocus(session, entry) ? [entry.id] : [])),
  );
  const next = nextFocusKey(
    rows.map((entry) => entry.id),
    id,
    (key) => open.has(key),
  );
  return focusOn(session, next, now);
}

/** Where the session picks, an entry takes the focus that nothing has. */
function pickFirst(session: NeedsYouSession, now: number): NeedsYouSession {
  const { focused, picksFirst, wentBack, linked } = session;
  if (focused !== null || !picksFirst || wentBack || linked !== null) return session;
  const first = needsYouRows(session).find((entry) => takesFocus(session, entry));
  return first === undefined ? session : focusOn(session, first.id, now);
}

/** The entry a link named takes the focus. One that no longer waits leaves the user the list. */
function openLinked(session: NeedsYouSession, loading: boolean, now: number): NeedsYouSession {
  if (session.linked === null) return pickFirst(session, now);
  if (isListed(session, session.linked)) return focusOn(session, session.linked, now);
  return loading ? session : { ...session, linked: null, wentBack: true };
}

/** The entry is done with: the focus moves on if it was there. */
function finish(session: NeedsYouSession, id: string, now: number): NeedsYouSession {
  const done = {
    ...session,
    errors: without(session.errors, id),
    typed: without(session.typed, id),
  };
  return session.focused?.id === id ? moveOn(done, id, now) : done;
}

/** One id can ask again, such as a run that pauses twice. This tells the two apart. */
const asksTheSame = (entry: NeedsYouEntry, before: NeedsYouEntry) =>
  entry.since === before.since &&
  (entry.kind !== "guest" || before.kind !== "guest" || entry.count === before.count);

function answered(session: NeedsYouSession, sent: NeedsYouEntry, now: number): NeedsYouSession {
  const landed = { ...session, sending: without(session.sending, sent.id) };
  const entry = session.listed.find((candidate) => candidate.id === sent.id);
  if (entry === undefined) return finish(landed, sent.id, now);
  const shown = asksTheSame(entry, sent);
  const kept = shown
    ? { ...landed, answered: new Map(session.answered).set(sent.id, sent) }
    : landed;
  if (shown && entry.kind !== "guest") return finish(kept, sent.id, now);
  // The entry stays: a guest can have more messages, and a run can pause again before the reply.
  return session.focused?.id === sent.id ? rest(kept, now) : pickFirst(kept, now);
}

function failed(
  session: NeedsYouSession,
  sent: NeedsYouEntry,
  error: string,
  now: number,
): NeedsYouSession {
  const settled = { ...session, sending: without(session.sending, sent.id) };
  const entry = needsYouRows(session).find((candidate) => candidate.id === sent.id);
  if (entry === undefined) return settled;
  const same = asksTheSame(entry, sent);
  const next = same ? { ...settled, errors: new Map(session.errors).set(sent.id, error) } : settled;
  if (session.focused?.id !== sent.id) return pickFirst(next, now);
  // Something else to read, or "Next" in the place of the answer that was pressed.
  return same && isListed(session, sent.id) ? next : rest(next, now);
}

function listed(
  session: NeedsYouSession,
  entries: ReadonlyArray<NeedsYouEntry>,
  loading: boolean,
  now: number,
): NeedsYouSession {
  if (entries === session.listed) {
    return session.linked === null ? session : openLinked(session, loading, now);
  }
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const focused = session.focused && (byId.get(session.focused.id) ?? session.focused);
  const moved: NeedsYouSession = {
    ...session,
    listed: entries,
    focused,
    answered: keeping(session.answered, (id, sent) => {
      const entry = byId.get(id);
      return entry !== undefined && asksTheSame(entry, sent);
    }),
  };
  const before = new Map(needsYouRows(session).map((entry) => [entry.id, entry]));
  const same = new Set<string>();
  for (const entry of needsYouRows(moved)) {
    const shown = before.get(entry.id);
    // An older server dates no guest message, so one that comes back is another one.
    const returned = byId.has(entry.id) && !isListed(session, entry.id);
    const undated = entry.kind === "guest" && entry.since === null;
    if (shown && asksTheSame(entry, shown) && !(returned && undated)) same.add(entry.id);
  }
  const next = {
    ...moved,
    errors: keeping(session.errors, (id) => same.has(id)),
    typed: keeping(session.typed, (id) => same.has(id)),
  };
  if (focused === null) return openLinked(next, loading, now);
  const waits = byId.has(focused.id);
  if (!waits && session.answered.has(focused.id)) return finish(next, focused.id, now);
  // Gone, back on the list, or another thing to read: a press meant for what was there must not
  // answer or leave.
  return waits === isListed(session, focused.id) && same.has(focused.id) ? next : rest(next, now);
}

/** The rules of the queue. Focus leaves an entry only when the user moves it or an answer lands. */
export function needsYouSession(session: NeedsYouSession, event: NeedsYouEvent): NeedsYouSession {
  switch (event.type) {
    case "listed":
      return listed(session, event.entries, event.loading, event.now);
    case "picksFirst":
      return session.picksFirst === event.picksFirst
        ? session
        : pickFirst({ ...session, picksFirst: event.picksFirst }, event.now);
    case "focus": {
      const next = focusOn(session, event.id, event.now);
      return { ...next, wentBack: next.focused === null };
    }
    case "move": {
      const rows = needsYouRows(session).map((entry) => entry.id);
      const next = stepFocusKey(rows, session.focused?.id ?? null, event.step, () => true);
      return { ...focusOn(session, next, event.now), wentBack: false };
    }
    case "rest":
      return rest(session, event.now);
    case "next":
      return session.focused === null ? session : moveOn(session, session.focused.id, event.now);
    case "sending": {
      const entry = needsYouRows(session).find((candidate) => candidate.id === event.id);
      if (entry === undefined || statusOf(session, entry) !== "open") return session;
      return {
        ...session,
        sending: new Map(session.sending).set(event.id, entry),
        answered: without(session.answered, event.id),
        errors: without(session.errors, event.id),
      };
    }
    case "answered": {
      const sent = session.sending.get(event.id);
      return sent === undefined ? session : answered(session, sent, event.now);
    }
    case "failed": {
      const sent = session.sending.get(event.id);
      return sent === undefined ? session : failed(session, sent, event.error, event.now);
    }
    case "typed":
      // A card's fields hold a secret or a pairing code, which is never stored.
      return session.focused?.id !== event.id || session.focused.kind === "card"
        ? session
        : { ...session, typed: new Map(session.typed).set(event.id, event.text) };
  }
}

/** One opening of the queue as state: it follows the list, and is written with what the user does. */
export function createNeedsYouSessionAtom(
  atoms: {
    readonly entriesAtom: Atom.Atom<ReadonlyArray<NeedsYouEntry>>;
    readonly loadingAtom: Atom.Atom<boolean>;
  },
  options: Parameters<typeof openNeedsYouSession>[0],
) {
  const sessionAtom: Atom.Writable<NeedsYouSession, NeedsYouEvent> = Atom.writable(
    (get): NeedsYouSession =>
      needsYouSession(
        Option.getOrElse(get.self<NeedsYouSession>(), () => openNeedsYouSession(options)),
        {
          type: "listed",
          entries: get(atoms.entriesAtom),
          loading: get(atoms.loadingAtom),
          // oxlint-disable-next-line effecttsgo/global-date -- Atom reads run outside an Effect runtime.
          now: Date.now(),
        },
      ),
    (context, event: NeedsYouEvent) =>
      context.setSelf(needsYouSession(context.get(sessionAtom), event)),
  ).pipe(Atom.withLabel("needs-you:session"));
  return sessionAtom;
}

/** The provider that asked can no longer take the answer, so the user goes to the thread. */
export const needsYouNotResumable = (body: NeedsYouBody | null | undefined): boolean =>
  (body?.kind === "approval" && body.approval.responseCapability === "not_resumable") ||
  (body?.kind === "question" && body.question.responseCapability === "not_resumable");

/** Why the request shown takes no answer, other than a rest that passes. */
export type NeedsYouStanding =
  | "gone"
  | "unreachable"
  /** A step the user does elsewhere. */
  | "action"
  | "not-resumable"
  | "failed"
  | "loading"
  /** Read, and this client has no way to show it. */
  | "unknown"
  | "read-only";

export function needsYouStanding(
  entry: NeedsYouEntry,
  /** Null for a card that is kept while another request shows. */
  status: NeedsYouFocusStatus | null,
  result: AsyncResult.AsyncResult<NeedsYouBody | null, unknown>,
  canAnswer: boolean,
): NeedsYouStanding | null {
  if (status === "gone" || status === "unreachable") return status;
  if (entry.kind === "action") return "action";
  const loaded = AsyncResult.value(result);
  const body = Option.getOrNull(loaded);
  if (needsYouNotResumable(body)) return "not-resumable";
  if (AsyncResult.isFailure(result) && body === null && !result.waiting) return "failed";
  if (Option.isNone(loaded)) return "loading";
  if (body === null && !("runId" in entry)) return "unknown";
  return canAnswer ? null : "read-only";
}

/**
 * The secret and link cards that were looked at and still wait. What is typed in one is nowhere
 * else, so a screen keeps them mounted. `before` is what this gave last, and comes back unchanged.
 */
export function needsYouOpenCards(
  session: NeedsYouSession,
  before: ReadonlyArray<NeedsYouEntry>,
): ReadonlyArray<NeedsYouEntry> {
  const cards = needsYouRows(session).filter(
    (entry) =>
      entry.kind === "card" &&
      (entry.id === session.focused?.id || before.some((card) => card.id === entry.id)),
  );
  return arrayElementsEqual(before, cards) ? before : cards;
}

/** Whether `body` is what `entry` asks. A screen can still hold the one it showed before. */
function isBodyOf(entry: NeedsYouEntry, body: NeedsYouBody): boolean {
  switch (body.kind) {
    case "approval":
      return entry.kind === "approval" && entry.requestId === body.approval.requestId;
    case "question":
      return entry.kind === "question" && entry.requestId === body.question.requestId;
    case "secret":
    case "link":
      return entry.kind === "card" && String(entry.requestId) === String(body.item.id);
    case "guest":
      return (
        entry.kind === "guest" &&
        entry.threadId === body.threadId &&
        entry.count === pendingGuestMessageCount(body.share) &&
        (entry.since === null || entry.since === guestMessagesSince(body.share))
      );
  }
}

/**
 * From when answers count, in epoch ms: the focus has rested and what it asks has been on screen.
 * Buttons look inactive until then.
 */
export const needsYouAnswersFrom = (
  session: NeedsYouSession,
  body: NeedsYouBody | null | undefined,
): number => Math.max(session.answersFrom, body == null ? 0 : body.readAt + NEEDS_YOU_SETTLE_MS);

/** Whether the focused entry can be answered now: it waits, it has been read, and focus rested. */
export function needsYouTakesAnswer(
  session: NeedsYouSession,
  body: NeedsYouBody | null | undefined,
  now: number,
): boolean {
  const { focused } = session;
  if (focused === null || needsYouFocusStatus(session) !== "open") return false;
  if (now < needsYouAnswersFrom(session, body)) return false;
  switch (focused.kind) {
    case "approval":
    case "question":
    case "card":
      return body != null && isBodyOf(focused, body) && !needsYouNotResumable(body);
    case "guest":
      // The message handled last is on screen until the list drops it. A server that dates none
      // cannot say when that is.
      return (
        body != null &&
        isBodyOf(focused, body) &&
        (focused.since === null || !session.answered.has(focused.id))
      );
    case "workflow-question":
    case "workflow-paused":
      return true;
    case "action":
      return false;
  }
}

export interface NeedsYouKeyPress {
  /** As `KeyboardEvent.key` names it. */
  readonly key: string;
  /** `mod` is the platform's command key: Cmd on Apple devices, Ctrl elsewhere. */
  readonly modifier: "none" | "mod" | "other";
  readonly repeat: boolean;
  /** Where the press lands: in a text field, on a control the key would press, or neither. */
  readonly target: "text" | "control" | "queue";
}

export type NeedsYouKeyAction =
  | { readonly type: "move"; readonly step: 1 | -1 }
  | { readonly type: "next" | "open" | "back" | "send" | "allow" | "decline" }
  /** The answer at this place, counted from 0. */
  | { readonly type: "option"; readonly index: number };

/** What a key does in the queue, or null when it does nothing there. */
export function needsYouKeyAction(
  session: NeedsYouSession,
  press: NeedsYouKeyPress,
  body: NeedsYouBody | null | undefined,
  now: number,
): NeedsYouKeyAction | null {
  const { key, modifier, repeat, target } = press;
  const sends = modifier === "mod" && key === "Enter";
  if (!sends && (modifier !== "none" || target === "text")) return null;
  if (target === "control" && (key === "Enter" || key === " ")) return null;
  switch (key) {
    case "j":
    case "ArrowDown":
      return { type: "move", step: 1 };
    case "k":
    case "ArrowUp":
      return { type: "move", step: -1 };
    case "Escape":
      return repeat ? null : { type: "back" };
  }
  const answer: NeedsYouKeyAction | null = sends
    ? { type: "send" }
    : key === "a"
      ? { type: "allow" }
      : key === "d"
        ? { type: "decline" }
        : /^[1-9]$/.test(key)
          ? { type: "option", index: Number(key) - 1 }
          : null;
  if (repeat || (answer === null && key !== "Enter")) return null;
  if (needsYouFocusStatus(session) === "gone") {
    return target === "text" || now < needsYouAnswersFrom(session, body) ? null : { type: "next" };
  }
  if (answer === null) return session.focused === null ? null : { type: "open" };
  // A number past the choices must not undo the pick before it.
  if (
    answer.type === "option" &&
    session.focused?.kind === "workflow-question" &&
    answer.index >= readWorkflowQuestion(session.focused.question).choices.length
  ) {
    return null;
  }
  return needsYouTakesAnswer(session, body, now) ? answer : null;
}
