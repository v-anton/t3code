// Threads as a workflow file sees them, all for inside `step` or `onEnd`.
import * as Effect from "effect/Effect";

import { checkOptions } from "./options.ts";
import { noteReference, threadReference } from "./runReferences.ts";
import { StepCalls } from "./stepServices.ts";
import { type StepCall, WorkflowThreads } from "./WorkflowThreads.ts";

// Files are not type-checked, and a run's data can hold nothing where an id was expected.
const checkText = (what: string, value: unknown) => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${what} is a text that is not empty, not ${String(value)}.`);
  }
};
const touched = (threadId: string) => noteReference(threadReference({ threadId }));

/** Makes one call that changes `threadId`, numbered so that the step run again repeats it. */
const change = Effect.fnUntraced(function* <A, E>(
  what: string,
  threadId: string,
  use: (threads: WorkflowThreads["Service"], call: StepCall) => Effect.Effect<A, E>,
) {
  checkText(`threads.${what}'s thread`, threadId);
  const threads = yield* WorkflowThreads;
  const calls = yield* StepCalls;
  const key = calls.next(`${what}/${encodeURIComponent(threadId)}`);
  const made = yield* use(threads, { key, behind: calls.behind });
  yield* touched(threadId);
  return made;
});

/** What a thread's turns did to its files. */
export const checkpoints = {
  /**
   * What the thread's latest turn that ended changed, or the turn `runId`. Files are kept a moment
   * after a turn ends, and until then this says `pending`; `none` says why there is no diff and
   * never will be.
   */
  diff: Effect.fnUntraced(function* (threadId: string, options?: { readonly runId?: string }) {
    checkText("checkpoints.diff's thread", threadId);
    checkOptions("checkpoints.diff", options, ["runId"]);
    if (options !== undefined) checkText("checkpoints.diff's `runId`", options.runId);
    const diff = yield* (yield* WorkflowThreads).diff(threadId, options?.runId);
    yield* touched(threadId);
    return diff;
  }),
};

/**
 * The app's own actions on a thread. A step that is run again repeats none of them: each is known
 * by the run, the step and its number among the step's calls of that kind on that thread.
 */
export const threads = {
  /** Wake a snoozed thread. One that is awake is left as it is. */
  unsnooze: (threadId: string) =>
    change("unsnooze", threadId, (all, call) => all.unsnooze(threadId, call)),
  /**
   * Fork a thread from its latest turn that ended, or from the turn `runId`, and give the new
   * thread's id. No agent starts in it until something is sent there.
   */
  fork: (threadId: string, options?: { readonly title?: string; readonly runId?: string }) =>
    change("fork", threadId, (all, call) => {
      checkOptions("threads.fork", options, ["title", "runId"]);
      if (options?.runId !== undefined) checkText("threads.fork's `runId`", options.runId);
      return all.fork(threadId, options, call);
    }).pipe(Effect.tap(touched)),
  /**
   * Put a message in a thread, whose agent then takes a turn on it. By default it waits for the
   * turn under way and is a turn of its own; `auto` and `steer` join that turn instead, or start
   * one when there is none.
   */
  send: (
    threadId: string,
    text: string,
    options?: { readonly mode?: "queue" | "auto" | "steer" },
  ) =>
    change("send", threadId, (all, call) => {
      checkText("threads.send's message", text);
      checkOptions("threads.send", options, ["mode"]);
      const mode: string = options?.mode ?? "queue";
      if (!["queue", "auto", "steer"].includes(mode)) {
        throw new Error(`threads.send's \`mode\` is "queue", "auto" or "steer", not "${mode}".`);
      }
      return all.send(threadId, text, options?.mode ?? "queue", call);
    }),
};
