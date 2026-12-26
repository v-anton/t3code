import { type M, mSource, msg, type Msg, part, plural } from "gt-i18n";

import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { readWorkflowQuestion } from "../workflows.ts";
import type { NeedsYouBody, NeedsYouEntry, NeedsYouSection } from "./needsYou.ts";
import { type NeedsYouFocusStatus, needsYouNotResumable } from "./needsYouSession.ts";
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

/** Why a request that is over takes no answer. Servers do not say which of these it was. */
export const noLongerWaitsReason = (resolve: M = mSource): string =>
  resolve(msg("This no longer waits for you. It was answered elsewhere, snoozed, or it ended."));

/** For an answer that stopped on its way without saying why. */
export const answerNotSentMessage = (resolve: M = mSource): string =>
  resolve(msg("Your answer was not sent. Try again."));

export interface NeedsYouKeyHint {
  readonly keys: ReadonlyArray<string>;
  readonly does: string;
}

/** What the queue's keys do while `entry` shows, for a line of shortcuts. */
export function needsYouKeyHints(
  entry: NeedsYouEntry,
  shown: {
    readonly status: NeedsYouFocusStatus | null;
    readonly body: AsyncResult.AsyncResult<NeedsYouBody | null, unknown>;
    readonly canAnswer: boolean;
    /** The keys that send an answer, as their keyboard names them. */
    readonly sendKeys: string;
  },
  resolve: M = mSource,
): ReadonlyArray<NeedsYouKeyHint> {
  const { kind } = entry;
  const body = Option.getOrNull(AsyncResult.value(shown.body));
  // While the request is on its way its keys show already, so they do not flash at every move.
  const answers =
    shown.status === "open" &&
    shown.canAnswer &&
    !needsYouNotResumable(body) &&
    !(AsyncResult.isFailure(shown.body) && body === null);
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
      ? msg("approve")
      : kind === "workflow-paused" && !entry.run.retired
        ? msg("resume")
        : kind === "guest"
          ? msg("send the first message")
          : body?.kind === "link"
            ? msg("choose the access")
            : null;
  const decline =
    (kind === "approval" && offers("decline")) || kind === "card"
      ? msg("decline")
      : kind === "workflow-paused"
        ? msg("cancel the run")
        : kind === "guest"
          ? msg("dismiss it")
          : null;
  const hint = (keys: ReadonlyArray<string>, does: string | Msg) => [{ keys, does: resolve(does) }];
  return [
    ...hint(["J", "K"], msg("move")),
    ...(answers && picks ? hint(["1–9"], msg({ context: "verb, choose an answer" })`pick`) : []),
    ...(answers && allow !== null ? hint(["A"], allow) : []),
    ...(answers && decline !== null ? hint(["D"], decline) : []),
    ...(answers && (asks || body?.kind === "secret")
      ? hint([shown.sendKeys], msg({ context: "verb, send the answer" })`send`)
      : []),
    ...hint(
      ["Enter"],
      shown.status === "gone"
        ? msg({ context: "verb, go to the next request" })`next`
        : "runId" in entry
          ? msg("open run")
          : msg("open thread"),
    ),
    ...hint(["Esc"], msg({ context: "verb, go back" })`back`),
  ];
}
