/// <reference lib="dom" />
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A thread snoozed until its pull request changes wakes with a note when it merges",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Release notes", messages: ["Start"] });
    const threadId = ThreadId.make(thread.threadId);
    const key = {
      threadId,
      host: "github.scenario.invalid",
      repository: "example/demo",
      number: 42,
    };

    const { before, after } = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const dispatch = client["orchestration.dispatchCommand"];
        const now = yield* DateTime.now;
        const iso = (days: number) => DateTime.formatIso(DateTime.add(now, { days }));
        const sync = (state: "open" | "merged") =>
          dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`${threadId}-${state}`),
            ...key,
            snapshot: {
              state,
              title: "Publish release notes",
              headBranch: "release-notes",
              baseBranch: "main",
              isDraft: false,
              updatedAt: iso(0),
              syncedAt: iso(0),
            },
            stack: null,
          });
        yield* dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`${threadId}-link`),
          ...key,
          url: "https://github.scenario.invalid/example/demo/pull/42",
          source: "manual",
        });
        yield* sync("open");
        yield* dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`${threadId}-snooze`),
          threadId,
          snoozedUntil: iso(30),
          untilPullRequestChanges: true,
        });
        const read = client["orchestration.getThreadProjection"]({ threadId });
        const before = yield* read;
        yield* sync("merged");
        return { before, after: yield* read };
      }).pipe(Effect.scoped),
    );

    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor();
    const note = screen.getByText("#42: merged");
    await note.waitFor({ timeout: 5_000 }).catch(() => {});
    await app.screenshot("thread-after-merge");
    expect({
      note: await note.isVisible(),
      newRuns: after.runs.length - before.runs.length,
      newMessages: after.messages.length - before.messages.length,
    }).toEqual({ note: true, newRuns: 0, newMessages: 0 });
  },
);
