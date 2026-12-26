import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { handoffCoverage } from "@t3tools/provider-core/server/handoffBudget";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";

import { remoteQuestionNotice } from "../peer/remoteQuestion.ts";
import { makeSideChatContext } from "./ContextHandoffService.ts";
import {
  combinePullRequestWatchWakes,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";
import {
  stoppedDelegatedTasksNote,
  stoppedPullRequestWatchesNote,
} from "./RestartBackgroundNote.ts";
import { TASK_CANCEL_STOPS_IT, withoutT3ToolDirections } from "./t3ToolDirections.ts";

const url = "https://github.com/acme/app/pull/42";
const news = (exhausted: boolean) =>
  pullRequestWatchMessage({
    number: 42,
    url,
    baseBranch: "main",
    headSha: null,
    report: {
      changes: [{ kind: "checks-passed", count: 8, required: true }],
      next: { startedAt: "2026-01-01T00:00:00.000Z" },
      exhausted,
    } as unknown as Parameters<typeof pullRequestWatchMessage>[0]["report"],
  });
const ended = (state: "merged" | "closed") =>
  pullRequestWatchEndMessage({
    number: 42,
    url,
    detail: { state, baseBranch: "main" } as Parameters<
      typeof pullRequestWatchEndMessage
    >[0]["detail"],
  });

/** What T3 writes to an agent, and the part of it that must still arrive. */
const WRITTEN: ReadonlyArray<readonly [name: string, text: string, kept: string]> = [
  ["pull request news", news(false).text, "8 required checks passed"],
  ["pull request news, last", news(true).text, "T3 Code stopped watching after"],
  ["merged pull request", ended("merged").text, "was merged into main"],
  ["closed pull request", ended("closed").text, "was closed without merging"],
  [
    "news on two pull requests",
    combinePullRequestWatchWakes([news(false), news(false), ended("closed")]).text,
    "wakes you on the next change",
  ],
  [
    "remote question",
    remoteQuestionNotice("task-1", "environment-1", "thread-1", "request-1"),
    "Delegated task task-1 is blocked on a question. The user can answer it",
  ],
  [
    "side chat",
    makeSideChatContext({ parentThreadId: ThreadId.make("thread-1"), digest: ["- Read a file"] }),
    "- Read a file",
  ],
  [
    "handoff",
    handoffCoverage({
      threadId: "thread-1",
      coveredRunOrdinals: { from: 1, to: 2 },
      items: [{ id: "item-1" }],
    }),
    "Items included below need no read.",
  ],
  [
    "stopped tasks",
    stoppedDelegatedTasksNote([
      { id: "task-1", title: "Review", prompt: "Review it" } as unknown as OrchestrationV2Subagent,
    ]),
    "start again what you still need:\n- Review",
  ],
  [
    "remote task that could not be followed",
    `It may still run there${TASK_CANCEL_STOPS_IT}.`,
    "It may still run there.",
  ],
  [
    "stopped watches",
    stoppedPullRequestWatchesNote([{ number: 42, url } as ThreadPullRequestLink]),
    `will not wake you on their changes:\n- #42 (${url})`,
  ],
];

const namedTools = (text: string) => [...T3_MCP_TOOL_NAMES].filter((name) => text.includes(name));

it.each(WRITTEN)("names no T3 tool in the text of a %s without T3 tools", (_name, text, kept) => {
  assert.isNotEmpty(namedTools(text));
  const without = withoutT3ToolDirections(text);
  assert.isEmpty(namedTools(without));
  assert.include(without, kept);
});
