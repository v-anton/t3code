import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Provider Sessions", () => {
  it.effect("resumes a thread natively again after its next turn start fails", () => {
    const story = Story.make({
      name: "session-resume-after-start-failure",
      providers: {
        codex: { driver: "codex", scriptResumeThread: true },
      },
    });
    const t1 = Thread.ref("resume-after-start-fail");
    return story(
      Story.runningTurn(t1, "first"),
      Story.emit(Provider.turnCompleted(t1)),

      // Second turn fails to start without closing the session; third turn must resume natively again.
      Story.when(Thread.send(t1, "second")),
      Story.call(Provider.startTurn, { threadId: t1, text: "second" }),
      Story.fail(Provider.startTurn, Provider.startError("transient start failure")),
      Story.runs(t1, ["completed", "failed"]),

      Story.when(Thread.send(t1, "third")),
      Story.call(Provider.resumeThread, { threadId: t1 }),
      Story.succeed(Provider.resumeThread),
      Story.call(Provider.startTurn, { threadId: t1, text: /third/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "failed", "completed"]),
    );
  });

  it.effect("fails a turn whose provider retry stalls past 15 minutes plus retry delay", () => {
    const story = Story.make({ name: "session-retry-stall" });
    const t1 = Thread.ref("retry-stall");
    const t2 = Thread.ref("retry-stall-other");
    const failure = makeProviderFailure({
      message: "Rate limit exceeded",
      code: "rate_limited",
      class: "usage_limit",
      retryable: true,
    });
    const retry = { attempt: 2, maxAttempts: 5, retryDelayMs: 60_000 };
    return story(
      Story.runningTurn(t1, "first"),
      Story.runningTurn(t2, "sibling"),
      Story.emit(
        Provider.turnItem(t1, {
          id: "retry-1",
          type: "error",
          status: "running",
          failure,
          retry,
        }),
      ),

      // 15 minutes is still within the 15m + 60s stall window.
      Story.advance("15 minutes"),
      // Activity on t1 proves the provider is alive and resets the stall window.
      Story.emit(
        Provider.turnItem(t1, {
          id: "compaction-1",
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status: "running",
        }),
      ),
      Story.advance("1 minute"),
      // Activity on another thread does not reset t1's stall window.
      Story.emit(
        Provider.turnItem(t2, {
          id: "compaction-other",
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status: "running",
        }),
      ),
      Story.advance("15 minutes"),
      // Crossing 15m + 60s triggers the watchdog interrupt and fails the stalled turn.
      Story.advance("1 minute"),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(
        Provider.turnItem(t1, {
          id: "retry-1",
          type: "error",
          status: "interrupted",
          failure,
          retry,
        }),
      ),
      Story.emit(Provider.noWait(Provider.turnInterrupted(t1))),
      Story.emit(Provider.turnCompleted(t2)),

      Story.runs(t1, ["failed"]),
      Story.runs(t2, ["completed"]),
      Story.projection(t1, (p) => {
        const errorItem = p.turnItems.find((item) => item.type === "error");
        assert.isDefined(errorItem);
        assert.equal(errorItem.status, "failed");
        assert.equal(errorItem.failure.code, "rate_limited");
        assert.equal(errorItem.failure.retryable, false);
        assert.deepEqual(errorItem.retry, retry);
      }),
    );
  });

  it.effect("renews a thread's memory index only when its native context lost it", () => {
    let renewals = 0;
    let lost = false;
    const story = Story.make({
      name: "session-memory-index",
      providers: { codex: { driver: "codex", scriptResumeThread: true } },
      memoryDelivery: {
        prepareSession: () => Effect.succeed({}),
        prepareTurn: () =>
          Effect.sync(() => {
            if (lost) renewals += 1;
            lost = false;
            return { memoryEnabled: true, memoryManifest: `index ${renewals}` };
          }),
        invalidateProviderThread: () =>
          Effect.sync(() => {
            lost = true;
          }),
      },
    });
    const t1 = Thread.ref("memory-index");
    const turnCarries = (text: string, memoryManifest: string) => [
      Story.call(Provider.startTurn, { threadId: t1, text, memoryManifest }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
    ];
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "one")),
      ...turnCarries("one", "index 0"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "two")),
      ...turnCarries("two", "index 0"),
      Story.emit(
        Provider.turnItem(t1, {
          id: "compaction-1",
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status: "completed",
        }),
      ),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "three")),
      ...turnCarries("three", "index 1"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.when(Thread.rollback(t1, 2, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),
      Story.when(Thread.send(t1, "four")),
      ...turnCarries("four", "index 2"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.emit(Provider.streamEnded(t1)),

      // A resumed native session still holds its index. One that is gone takes the index with it.
      Story.when(Thread.send(t1, "five")),
      Story.call(Provider.resumeThread, { threadId: t1 }),
      Story.succeed(Provider.resumeThread),
      ...turnCarries("five", "index 2"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.emit(Provider.streamEnded(t1)),
      Story.when(Thread.send(t1, "six")),
      Story.call(Provider.resumeThread, { threadId: t1 }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: ProviderSessionId.make("story-session"),
            providerThreadId,
          }),
      ),
      Story.call(Provider.startTurn, { threadId: t1, text: /six/, memoryManifest: "index 3" }),
      Story.succeed(Provider.startTurn),
    );
  });
});
