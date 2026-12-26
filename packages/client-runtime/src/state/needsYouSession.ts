import { nextFocusKey, stepFocusKey } from "../listFocus.ts";
import { compareNeedsYouEntries, type NeedsYouBody, type NeedsYouEntry } from "./needsYou.ts";

/**
 * How long answers are ignored once focus moves by itself. A second press lands within this time
 * on a request nobody has read yet.
 */
const SETTLE_MS = 500;

/** One opening of the queue: where the focus is, and what became of each answer. */
export interface NeedsYouSession {
  /** The entries as last listed, answered ones included. */
  readonly listed: ReadonlyArray<NeedsYouEntry>;
  /** As last listed, so it stays readable once it is no longer waiting. */
  readonly focused: NeedsYouEntry | null;
  /** Whether an entry takes the focus when nothing has it. A phone's list leaves that to a tap. */
  readonly picksFirst: boolean;
  /** Answered here and still listed, by id, each with when it had started to wait. */
  readonly answered: ReadonlyMap<string, string | null>;
  /** Answers on their way, by id, each with the entry as it was answered. */
  readonly sending: ReadonlyMap<string, NeedsYouEntry>;
  /** Guest entries whose list row does not show the last answer yet. */
  readonly settling: ReadonlySet<string>;
  /** Why the last answer to an entry failed, until the next try. */
  readonly errors: ReadonlyMap<string, string>;
  /** What the user typed, by entry. The apps drop a request's draft once the request is over. */
  readonly typed: ReadonlyMap<string, string>;
  /** Answers count from this moment, in epoch ms. */
  readonly answersFrom: number;
}

export type NeedsYouEvent =
  | {
      readonly type: "listed";
      readonly entries: ReadonlyArray<NeedsYouEntry>;
      readonly now: number;
    }
  /** The user picked an entry, or null to go back to the list. */
  | { readonly type: "focus"; readonly id: string | null }
  | { readonly type: "move"; readonly step: 1 | -1 }
  /** Leave an entry that is no longer waiting. */
  | { readonly type: "next"; readonly now: number }
  | { readonly type: "sending"; readonly id: string }
  /** The answer landed. For a link card that is only once the card does not say it failed. */
  | { readonly type: "answered"; readonly id: string; readonly now: number }
  | { readonly type: "failed"; readonly id: string; readonly error: string }
  | { readonly type: "typed"; readonly id: string; readonly text: string };

export const openNeedsYouSession = (options: {
  readonly picksFirst: boolean;
}): NeedsYouSession => ({
  listed: [],
  focused: null,
  picksFirst: options.picksFirst,
  answered: new Map(),
  sending: new Map(),
  settling: new Set(),
  errors: new Map(),
  typed: new Map(),
  answersFrom: 0,
});

const isListed = (session: NeedsYouSession, id: string) =>
  session.listed.some((entry) => entry.id === id);

/** The list as shown: without what was answered here, and with the focused entry in its place. */
export function needsYouRows(session: NeedsYouSession): ReadonlyArray<NeedsYouEntry> {
  const { listed, focused, answered } = session;
  const rows = answered.size === 0 ? listed : listed.filter((entry) => !answered.has(entry.id));
  return focused === null || rows.some((entry) => entry.id === focused.id)
    ? rows
    : [...rows, focused].sort(compareNeedsYouEntries);
}

/** `gone`: answered elsewhere, ended with its agent, or expired. It takes no answer any more. */
export type NeedsYouFocusStatus = "open" | "sending" | "gone" | "unreachable";

export function needsYouFocusStatus(session: NeedsYouSession): NeedsYouFocusStatus | null {
  const { focused } = session;
  if (focused === null) return null;
  if (session.sending.has(focused.id) || session.settling.has(focused.id)) return "sending";
  if (!isListed(session, focused.id)) return "gone";
  return focused.section === "unreachable" ? "unreachable" : "open";
}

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

const focusOn = (session: NeedsYouSession, id: string | null): NeedsYouSession => ({
  ...session,
  focused: needsYouRows(session).find((entry) => entry.id === id) ?? null,
});

/** Focus leaves `id` for the next entry that can be answered. */
function moveOn(session: NeedsYouSession, id: string, now: number): NeedsYouSession {
  const rows = needsYouRows(session);
  const open = new Set(
    rows.flatMap((entry) =>
      entry.id === id || entry.section === "unreachable" || session.sending.has(entry.id)
        ? []
        : [entry.id],
    ),
  );
  const next = nextFocusKey(
    rows.map((entry) => entry.id),
    id,
    (key) => open.has(key),
  );
  return { ...focusOn(session, next), answersFrom: now + SETTLE_MS };
}

/** The entry is done with: it leaves the list, and focus moves on if it was there. */
function finish(session: NeedsYouSession, entry: NeedsYouEntry, now: number): NeedsYouSession {
  const settling = new Set(session.settling);
  settling.delete(entry.id);
  const done = {
    ...session,
    settling,
    errors: without(session.errors, entry.id),
    typed: without(session.typed, entry.id),
  };
  const moved = session.focused?.id === entry.id ? moveOn(done, entry.id, now) : done;
  return isListed(session, entry.id)
    ? { ...moved, answered: new Map(session.answered).set(entry.id, entry.since) }
    : moved;
}

function listed(
  session: NeedsYouSession,
  entries: ReadonlyArray<NeedsYouEntry>,
  now: number,
): NeedsYouSession {
  if (entries === session.listed) return session;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const before = new Map(session.listed.map((entry) => [entry.id, entry]));
  const focused = session.focused && (byId.get(session.focused.id) ?? session.focused);
  const known = (id: string) => byId.has(id) || focused?.id === id;
  const next: NeedsYouSession = {
    ...session,
    listed: entries,
    focused,
    // The same run can pause again, which is another entry to answer.
    answered: keeping(session.answered, (id, since) => byId.get(id)?.since === since),
    settling: new Set([...session.settling].filter((id) => byId.get(id) === before.get(id))),
    errors: keeping(session.errors, known),
    typed: keeping(session.typed, known),
  };
  if (focused !== null) {
    return session.settling.has(focused.id) && !byId.has(focused.id)
      ? finish(next, focused, now)
      : next;
  }
  const first = session.picksFirst
    ? needsYouRows(next).find((entry) => entry.section !== "unreachable")
    : undefined;
  return first === undefined ? next : { ...next, focused: first, answersFrom: now + SETTLE_MS };
}

/** The rules of the queue. Focus moves only on a user's action or on an answer that landed. */
export function needsYouSession(session: NeedsYouSession, event: NeedsYouEvent): NeedsYouSession {
  switch (event.type) {
    case "listed":
      return listed(session, event.entries, event.now);
    case "focus":
      return { ...focusOn(session, event.id), picksFirst: event.id !== null };
    case "move": {
      const rows = needsYouRows(session).map((entry) => entry.id);
      return focusOn(
        session,
        stepFocusKey(rows, session.focused?.id ?? null, event.step, () => true),
      );
    }
    case "next":
      return session.focused === null ? session : moveOn(session, session.focused.id, event.now);
    case "sending": {
      const entry = needsYouRows(session).find((candidate) => candidate.id === event.id);
      if (entry === undefined) return session;
      return {
        ...session,
        sending: new Map(session.sending).set(event.id, entry),
        errors: without(session.errors, event.id),
      };
    }
    case "answered": {
      const sent = session.sending.get(event.id);
      if (sent === undefined) return session;
      const settled = { ...session, sending: without(session.sending, event.id) };
      const entry = session.listed.find((candidate) => candidate.id === event.id);
      // A guest entry is done with its last message. The list says when, before or after this.
      if (sent.kind !== "guest" || entry === undefined) return finish(settled, sent, event.now);
      return entry === sent
        ? { ...settled, settling: new Set(session.settling).add(event.id) }
        : settled;
    }
    case "failed": {
      const settled = { ...session, sending: without(session.sending, event.id) };
      return isListed(session, event.id) || session.focused?.id === event.id
        ? { ...settled, errors: new Map(session.errors).set(event.id, event.error) }
        : settled;
    }
    case "typed":
      // A card's fields hold a secret or a pairing code, which is never stored.
      return session.focused?.id !== event.id || session.focused.kind === "card"
        ? session
        : { ...session, typed: new Map(session.typed).set(event.id, event.text) };
  }
}

/** The provider that asked can no longer take the answer, so the user goes to the thread. */
export const needsYouNotResumable = (body: NeedsYouBody | null | undefined): boolean =>
  (body?.kind === "approval" && body.approval.responseCapability === "not_resumable") ||
  (body?.kind === "question" && body.question.responseCapability === "not_resumable");

/** Whether the focused entry can be answered now: it waits, it has been read, and focus rested. */
export function needsYouTakesAnswer(
  session: NeedsYouSession,
  body: NeedsYouBody | null | undefined,
  now: number,
): boolean {
  const { focused } = session;
  if (focused === null || needsYouFocusStatus(session) !== "open" || now < session.answersFrom) {
    return false;
  }
  switch (focused.kind) {
    case "approval":
    case "question":
    case "card":
    case "guest":
      return body != null && !needsYouNotResumable(body);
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
  /** The key is held down. */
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
  if (needsYouFocusStatus(session) === "gone") return { type: "next" };
  if (answer === null) return session.focused === null ? null : { type: "open" };
  return needsYouTakesAnswer(session, body, now) ? answer : null;
}
