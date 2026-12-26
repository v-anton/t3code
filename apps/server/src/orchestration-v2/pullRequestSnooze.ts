import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestComment } from "@t3tools/contracts/pullRequest";
import { MAX_SNOOZE_PRESET_MINUTES } from "@t3tools/contracts/settings";
import type {
  ThreadPullRequestLink,
  ThreadSnoozeCondition,
  ThreadSnoozePullRequest,
} from "@t3tools/contracts/threadPullRequest";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import * as DateTime from "effect/DateTime";

import {
  awaitablePullRequests,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import { evaluatePullRequestWatch, type PullRequestWatchChange } from "./pullRequestWatch.ts";

const PASS_CONFIRM_MS = 60_000;
const LISTED_NAMES = 5;

export type PullRequestSnoozeWake = Extract<
  Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "thread.pull-request-snooze.sync" }
  >["update"],
  { readonly wake: unknown }
>["wake"];

export function pullRequestSnoozeOf(
  thread: Pick<OrchestrationV2AppThread, "snoozedUntil" | "snoozedAt" | "snoozeCondition">,
): ThreadSnoozeCondition | null {
  const condition = thread.snoozeCondition;
  return condition != null &&
    thread.snoozedUntil != null &&
    thread.snoozedAt != null &&
    DateTime.formatIso(thread.snoozedAt) === condition.startedAt
    ? condition
    : null;
}

export function startPullRequestSnooze(
  thread: OrchestrationV2AppThread,
  requestedUntil: DateTime.Utc,
  now: DateTime.Utc,
): Required<
  Pick<OrchestrationV2AppThread, "pullRequests" | "snoozedUntil" | "snoozeCondition">
> | null {
  const awaited = awaitablePullRequests(thread);
  if (awaited.length === 0) return null;
  const startedAt = DateTime.formatIso(now);
  const linked = threadPullRequestsOf(thread);
  const branch = thread.branchPullRequest;
  const linkOf = (key: (typeof awaited)[number]) =>
    linked.find((link) => threadPullRequestKeysEqual(link, key));
  return {
    // Only links are read from the host, so a pull request known by its branch gets one.
    pullRequests: [
      ...linked,
      ...awaited.flatMap((key): ReadonlyArray<ThreadPullRequestLink> =>
        linkOf(key) !== undefined || branch == null
          ? []
          : [
              {
                ...key,
                url: canonicalizeGitCafePullRequestUrl(branch.url),
                source: "manual",
                linkedAt: startedAt,
                snapshot: null,
                stack: null,
              },
            ],
      ),
    ],
    snoozedUntil: DateTime.min(
      requestedUntil,
      DateTime.add(now, { minutes: MAX_SNOOZE_PRESET_MINUTES }),
    ),
    snoozeCondition: {
      kind: "pull-request",
      startedAt,
      pullRequests: awaited.map((key) => ({
        ...key,
        baseline: {
          startedAt,
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: startedAt,
          remarkIds: [],
          // A host still working out a conflict reads as unknown, so the last sync says it is old.
          conflicting: linkOf(key)?.snapshot?.mergeability === "conflicting",
          rebaseRequired: linkOf(key)?.snapshot?.rebaseRequired,
          wakes: 0,
          awaitingBaseline: "all",
          // CI running now can finish before the first read, which would take the result as old.
          checksPending: linkOf(key)?.snapshot?.checksState === "pending",
        },
      })),
    },
  };
}

export function reconcilePullRequestSnooze(
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  if (thread.snoozeCondition == null) return thread;
  const condition = pullRequestSnoozeOf(thread);
  if (condition === null) return { ...thread, snoozeCondition: null };
  const linked = visibleThreadPullRequests(threadPullRequestsOf(thread));
  const pullRequests = condition.pullRequests.filter((entry) =>
    linked.some((link) => threadPullRequestKeysEqual(entry, link)),
  );
  if (thread.archivedAt !== null || pullRequests.length === 0) {
    return {
      ...thread,
      snoozedUntil: null,
      snoozedAt: null,
      lastSnoozeWakeAt: now,
      snoozeCondition: null,
    };
  }
  return pullRequests.length === condition.pullRequests.length
    ? thread
    : { ...thread, snoozeCondition: { ...condition, pullRequests } };
}

const listNames = (all: ReadonlyArray<string>) => {
  const names = [...new Set(all)].toSorted();
  const more = names.length - LISTED_NAMES;
  return `${names.slice(0, LISTED_NAMES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

const describe = (
  change: PullRequestWatchChange,
): { readonly summary: string; readonly detail: string } | null => {
  switch (change.kind) {
    case "checks-failed":
      return {
        summary: "checks failed",
        detail: `Failed: ${listNames(change.failed.map(({ name }) => name))}.`,
      };
    case "checks-passed":
      return change.required
        ? { summary: "required checks passed", detail: "All required checks passed." }
        : { summary: "checks passed", detail: "All checks passed." };
    case "remarks": {
      const authors = listNames(change.remarks.map((remark) => remark.author?.login ?? "ghost"));
      return change.remarks.some((remark) => remark.kind !== "issue-comment")
        ? { summary: "new review", detail: `Review from ${authors}.` }
        : { summary: "new comment", detail: `Comment from ${authors}.` };
    }
    case "conflicting":
      return { summary: "merge conflict", detail: "It now conflicts with its base branch." };
    case "needs-rebase":
      return { summary: "rebase needed", detail: "It now needs a rebase before it can merge." };
    case "merge-queue-removed":
      return {
        summary: "removed from the merge queue",
        detail: "It left the merge queue without merging.",
      };
    case "checks-finished":
    case "checks-awaiting-approval":
    case "no-checks":
      return null;
  }
};

const isBad = ({ kind }: PullRequestWatchChange) =>
  kind === "checks-failed" ||
  kind === "conflicting" ||
  kind === "needs-rebase" ||
  kind === "merge-queue-removed";

export function evaluatePullRequestSnooze(
  entry: ThreadSnoozePullRequest,
  detail: Parameters<typeof evaluatePullRequestWatch>[1],
  remarks: ReadonlyArray<PullRequestComment> | null,
  now: number,
): { readonly next: ThreadSnoozePullRequest; readonly wake: PullRequestSnoozeWake | null } {
  const { baseline, unconfirmedPass: seenPass, ...key } = entry;
  const report = evaluatePullRequestWatch(baseline, detail, remarks, now);
  // The watch repeats a conflict that a push left in place, so its agent goes on. Here it is old.
  const keptConflict = baseline.conflicting && detail.mergeability !== "mergeable";
  const keptRebase = baseline.rebaseRequired === true && detail.rebaseRequired !== false;
  const { headSha, passedChecks: checks } = report.next;
  const samePass =
    seenPass !== undefined &&
    seenPass.headSha === headSha &&
    seenPass.checks.join("\n") === checks.join("\n")
      ? seenPass
      : undefined;
  const passed = report.changes.some(({ kind }) => kind === "checks-passed");
  const untold =
    baseline.headSha === null || baseline.headSha === headSha
      ? {
          passed: baseline.passed,
          passedChecks: baseline.passedChecks,
          owedChecks: baseline.owedChecks ?? [],
        }
      : { passed: false, passedChecks: [], owedChecks: [] };
  const confirmed = samePass !== undefined && now - Date.parse(samePass.at) >= PASS_CONFIRM_MS;
  const news = report.changes.flatMap((change) => {
    if (change.kind === "conflicting" && keptConflict) return [];
    if (change.kind === "needs-rebase" && keptRebase) return [];
    if (change.kind === "checks-passed" && !confirmed) return [];
    const described = describe(change);
    return described === null ? [] : [{ change, ...described }];
  });
  return {
    next: {
      ...key,
      baseline: {
        ...report.next,
        conflicting: keptConflict || report.next.conflicting,
        ...(keptRebase && { rebaseRequired: true }),
        // An unconfirmed pass stays untold, so the next read finds it again.
        ...(passed && !confirmed && untold),
      },
      ...(passed &&
        !confirmed && {
          unconfirmedPass: samePass ?? {
            headSha,
            checks,
            at: DateTime.formatIso(DateTime.makeUnsafe(now)),
          },
        }),
    },
    wake:
      news.length === 0
        ? null
        : {
            outcome: news.some(({ change }) => isBad(change))
              ? "failed"
              : news.every(({ change }) => change.kind === "checks-passed")
                ? "completed"
                : "updated",
            summary: `#${entry.number}: ${news.map(({ summary }) => summary).join(", ")}`,
            detail: news.map((part) => part.detail).join("\n"),
          },
  };
}

export function combinePullRequestSnoozeWakes(
  wakes: readonly [PullRequestSnoozeWake, ...ReadonlyArray<PullRequestSnoozeWake>],
): PullRequestSnoozeWake {
  return {
    outcome: wakes.some(({ outcome }) => outcome === "failed")
      ? "failed"
      : wakes.every(({ outcome }) => outcome === "completed")
        ? "completed"
        : "updated",
    summary: wakes.map(({ summary }) => summary).join("; "),
    detail: wakes.map(({ detail }) => detail).join("\n"),
  };
}

type SnoozedThread = Parameters<typeof pullRequestSnoozeOf>[0] &
  Parameters<typeof threadPullRequestsOf>[0];

/** What became of the pull requests that a snooze waits for, once one was merged or closed. */
export function endedPullRequestsOfSnooze(thread: SnoozedThread): PullRequestSnoozeWake | null {
  const condition = pullRequestSnoozeOf(thread);
  if (condition === null) return null;
  const [ended, ...alsoEnded] = visibleThreadPullRequests(threadPullRequestsOf(thread)).flatMap(
    (link): ReadonlyArray<PullRequestSnoozeWake> => {
      const { snapshot, number } = link;
      if (
        snapshot === null ||
        snapshot.state === "open" ||
        !condition.pullRequests.some((entry) => threadPullRequestKeysEqual(entry, link))
      ) {
        return [];
      }
      return snapshot.state === "merged"
        ? [
            {
              outcome: "completed",
              summary: `#${number}: merged`,
              detail: `Merged into ${snapshot.baseBranch}.`,
            },
          ]
        : [
            {
              outcome: "updated",
              summary: `#${number}: closed`,
              detail: "Closed without merging.",
            },
          ];
    },
  );
  return ended === undefined ? null : combinePullRequestSnoozeWakes([ended, ...alsoEnded]);
}

/** What a snooze that is over has to tell: what became of its pull requests, else its time limit. */
export function pullRequestSnoozeEnd(
  thread: SnoozedThread,
  now: DateTime.Utc,
): PullRequestSnoozeWake | null {
  const ended = endedPullRequestsOfSnooze(thread);
  if (ended !== null) return ended;
  const condition = pullRequestSnoozeOf(thread);
  if (condition === null || thread.snoozedUntil == null) return null;
  if (DateTime.isGreaterThan(thread.snoozedUntil, now)) return null;
  const numbers = listNames(condition.pullRequests.map(({ number }) => `#${number}`));
  return {
    outcome: "updated",
    summary: `${numbers}: snooze time limit reached`,
    detail: `T3 Code saw no change to ${numbers} before the snooze ran out.`,
  };
}
