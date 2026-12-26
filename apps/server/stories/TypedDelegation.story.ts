import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const outputSchema = {
  type: "object",
  properties: { bugs: { type: "number" } },
  required: ["bugs"],
  additionalProperties: false,
};

const lastWake = (parent: OrchestrationV2ThreadProjection) =>
  parent.messages.findLast((message) => message.delegatedCompletion !== undefined)?.text ?? "";

describe("Spec: Typed Delegation", () => {
  const story = Story.make({
    name: "typed-delegation",
    continueThreadsAfterServerUpdate: true,
  });
  const parent = Thread.ref("typed-parent");
  const child = Thread.ref("typed-child");
  const delegated = [
    Story.runningTurn(parent, "delegate an audit"),
    Story.when(Thread.delegate(parent, "audit", { as: child, outputSchema })),
    Story.turnStarts(child, /audit[\s\S]*t3_submit_output/),
    Story.emit(Provider.turnCompleted(parent)),
  ];

  it.effect("wakes the parent with the value, and keeps the report for people", () =>
    story(
      ...delegated,
      Story.when(Thread.submitOutput(child, { bugs: 2 })),
      Story.emit(Provider.assistantMessage(child, "Found two bugs in the parser.")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /returned this `output`:\n\{"bugs":2\}/),
      Story.projection(parent, (p) => {
        assert.notInclude(lastWake(p), "parser");
        assert.equal(p.subagents[0]?.result, "Found two bugs in the parser.");
      }),
    ),
  );

  it.effect("a child that submits nothing is asked again before the parent wakes once", () =>
    story(
      ...delegated,
      Story.emit(Provider.assistantMessage(child, "Found two bugs in the parser.")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /call `t3_submit_output` now[\s\S]*"bugs"/),
      Story.projection(parent, (p) => assert.isNull(p.subagents[0]?.result ?? null)),
      Story.when(Thread.submitOutput(child, { bugs: 2 })),
      Story.emit(Provider.assistantMessage(child, "Submitted.")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /\{"bugs":2\}/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
      Story.projection(parent, (p) =>
        assert.equal(p.subagents[0]?.result, "Found two bugs in the parser."),
      ),
    ),
  );

  it.effect("a child that never submits ends with its report marked as unvalidated", () =>
    story(
      ...delegated,
      Story.emit(Provider.assistantMessage(child, "Found two bugs in the parser.")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /t3_submit_output/),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /t3_submit_output/),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(
        parent,
        /no `output`\. The task submitted no result that fits the schema, after being asked again 2 times\. Its report, which nothing validated:\nFound two bugs/,
      ),
      Story.runs(child, ["completed", "completed", "completed"]),
    ),
  );

  it.effect(
    "a restart while a child is asked again costs it no ask and wakes the parent once",
    () =>
      story(
        ...delegated,
        Story.emit(Provider.assistantMessage(child, "Found two bugs in the parser.")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(child, /t3_submit_output/),
        Story.reconcile("startup"),
        Story.turnStarts(child, /t3_submit_output/),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(child, /t3_submit_output/),
        Story.when(Thread.submitOutput(child, { bugs: 2 })),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /\{"bugs":2\}/),
        Story.runs(parent, ["completed", "running"]),
        Story.runs(child, ["completed", "cancelled", "completed", "completed"]),
      ),
  );

  it.effect.each(["fails", "is stopped"] as const)("a child that %s is not asked again", (ending) =>
    story(
      ...delegated,
      ...(ending === "fails"
        ? [Story.emit(Provider.turnFailed(child, { message: "usage limit", class: "usage_limit" }))]
        : [Story.when(Thread.stop(child)), Story.turnInterrupts(child)]),
      Story.turnStarts(
        parent,
        ending === "fails"
          ? /no `output`\. The task failed before it submitted a result\./
          : /no `output`\. The task was stopped before it submitted a result\./,
      ),
      Story.projection(child, (p) => assert.lengthOf(p.runs, 1)),
    ),
  );

  it.effect("a child stopped while it waits on its own subagent is not asked again", () => {
    const grandchild = Thread.ref("typed-grandchild");
    return story(
      ...delegated,
      Story.when(Thread.delegate(child, "check the lexer", { as: grandchild })),
      Story.turnStarts(grandchild, /check the lexer/),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(Thread.stop(child)),
      Story.call(Provider.interruptTurn, { threadId: child }),
      Story.succeed(Provider.interruptTurn),
      Story.turnInterrupts(grandchild),
      Story.turnStarts(parent, /no `output`\. The task was stopped before it submitted a result\./),
      Story.projection(child, (p) => assert.lengthOf(p.runs, 1)),
    );
  });

  it.effect("a schema sent to a finished child comes back from its new task", () =>
    story(
      Story.runningTurn(parent, "delegate an audit"),
      Story.when(Thread.delegate(parent, "audit", { as: child })),
      Story.turnStarts(child, /audit/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "Found two bugs in the parser.")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /Found two bugs/),
      Story.when(
        Thread.send(child, "count them", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parent,
          outputSchema,
        }),
      ),
      Story.turnStarts(child, /count them/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /t3_submit_output/),
      Story.when(Thread.submitOutput(child, { bugs: 2 })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /\{"bugs":2\}/),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isUndefined(p.subagents[0]?.output);
      }),
    ),
  );
});
