import { type M, mSource, msg, type Msg, part, plural } from "gt-i18n";

import { readWorkflowQuestion } from "../workflows.ts";
import type { NeedsYouEntry, NeedsYouSection } from "./needsYou.ts";
import type { AskingThreadParent } from "./threadShell.ts";

export const NEEDS_YOU_SECTION_TITLES = {
  approvals: msg("Approvals"),
  questions: msg("Questions"),
  workflows: msg("Workflows"),
  guests: msg("Guest messages"),
  unreachable: msg("Not connected"),
} satisfies Record<NeedsYouSection, string | Msg>;

/** What an entry asks, as far as the list can say it. A card's body tells the two kinds apart. */
export function needsYouAsks(
  entry: NeedsYouEntry,
  card: "secret" | "link" | null = null,
  resolve: M = mSource,
): string {
  switch (entry.kind) {
    case "approval":
      return resolve(msg("Wants approval"));
    case "question":
      return resolve(msg("Has a question"));
    case "card":
      return card === "secret"
        ? resolve(msg("Needs a secret"))
        : card === "link"
          ? resolve(msg("Wants to link a machine"))
          : resolve(msg("Needs a secret or a machine link"));
    case "action":
      return entry.description ?? resolve(msg("Waits for you to finish a step"));
    case "guest":
      return resolve(
        msg`${plural(
          { count: entry.count },
          {
            one: part`${{ count: entry.count }} guest message`,
            other: part`${{ count: entry.count }} guest messages`,
          },
        )}`,
      );
    case "workflow-question":
      return readWorkflowQuestion(entry.question).title;
    case "workflow-paused":
      return resolve(msg("Paused"));
  }
}

export const needsYouRelation = (parent: AskingThreadParent, resolve: M = mSource): string =>
  parent.sideChat
    ? resolve(msg`Side chat of ${{ title: parent.title }}`)
    : resolve(msg`Subagent of ${{ title: parent.title }}`);

/** The queue's name with the number on its badge, for a screen reader. */
export const needsYouLabel = (count: number, resolve: M = mSource): string =>
  resolve(
    count === 0
      ? msg({ context: "the list of everything that waits on the user" })`Needs you`
      : msg`Needs you, ${{ count }} waiting`,
  );

/** The number as a badge shows it, or null for none. */
export const needsYouBadge = (count: number): string | null =>
  count === 0 ? null : count > 99 ? "99+" : String(count);

/** What a row says in place of what its entry asked, once that takes no answer any more. */
export const noLongerWaitsMessage = (resolve: M = mSource): string =>
  resolve(msg({ context: "a request that is over" })`No longer waits`);

/** For an answer that stopped on its way without saying why. */
export const answerNotSentMessage = (resolve: M = mSource): string =>
  resolve(msg("Your answer was not sent. Try again."));
