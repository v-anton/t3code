import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { M } from "gt-i18n";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { linkRequestDisplay } from "../linkRequest.ts";
import type { createNeedsYouAtoms, NeedsYouBody, NeedsYouEntry } from "./needsYou.ts";
import { type createNeedsYouSessionAtom, needsYouTakesAnswer } from "./needsYouSession.ts";
import { runAtomCommand } from "./runtime.ts";

interface NeedsYouWords {
  readonly resolve: M;
  readonly access: (access: AuthMcpClientAccess) => string;
}

// oxlint-disable-next-line effecttsgo/global-date -- answers are pressed outside an Effect runtime
const now = () => Date.now();

/** The answers given in one opening of the queue: when one counts, and what became of it. */
export function createNeedsYouAnswers(
  registry: AtomRegistry.AtomRegistry,
  needsYou: Pick<ReturnType<typeof createNeedsYouAtoms>, "bodyAtom" | "readLinkCard">,
  sessionAtom: ReturnType<typeof createNeedsYouSessionAtom>,
) {
  const retries = new Map<string, () => void>();

  const readBody = (entry: NeedsYouEntry): NeedsYouBody | null =>
    Option.getOrNull(AsyncResult.value(registry.get(needsYou.bodyAtom(entry))));

  /** A machine that refused the link says so only in the card: the answer itself went through. */
  const linkFailure = async (entry: NeedsYouEntry, words: NeedsYouWords) => {
    const body = readBody(entry);
    if (body?.kind !== "link") return null;
    const { id, threadId } = body.item;
    const card = await runAtomCommand(
      registry,
      needsYou.readLinkCard,
      { environmentId: entry.environmentId, input: { id, threadId } },
      { reportFailure: false },
    );
    if (card._tag === "Failure" || card.value?.linkStatus !== "failed") return null;
    const display = linkRequestDisplay(card.value, "local", words.access, words.resolve);
    return display.kind === "answered" ? display.label : null;
  };

  return {
    readBody,
    /** Whether an answer to `entry` counts now. If so it is on its way, and the caller sends it. */
    begin: (entry: NeedsYouEntry, retry?: () => void): boolean => {
      const session = registry.get(sessionAtom);
      if (session.focused?.id !== entry.id) return false;
      if (!needsYouTakesAnswer(session, readBody(entry), now())) return false;
      if (retry) retries.set(entry.id, retry);
      registry.set(sessionAtom, { type: "sending", id: entry.id });
      return true;
    },
    /** Sends the last answer to `entry` once more. */
    retry: (entry: NeedsYouEntry) => retries.get(entry.id)?.(),
    /** `moveOn` runs the change that takes the screen to another request. */
    settle: async (
      entry: NeedsYouEntry,
      failure: string | null,
      words: NeedsYouWords,
      moveOn: (change: () => void) => void,
    ): Promise<void> => {
      const { id } = entry;
      const error = failure ?? (await linkFailure(entry, words));
      if (error !== null) {
        return registry.set(sessionAtom, { type: "failed", id, error, now: now() });
      }
      const answered = () => registry.set(sessionAtom, { type: "answered", id, now: now() });
      // Someone who went on to another request keeps their place in it.
      if (registry.get(sessionAtom).focused?.id === id) moveOn(answered);
      else answered();
      // Without a date from the server, nothing else says that other messages took their place.
      if (entry.kind === "guest" && entry.since === null) {
        registry.refresh(needsYou.bodyAtom(entry));
      }
    },
  };
}
