// Written the way an agent with only the skill would write it.
const { workflow, agent, skip, on, Event } = T3;

export default [
  workflow(
    "turn-digest",
    {
      version: 1,
      payload: Event,
      triggers: [on({ types: ["thread.run_settled"], projectIds: ["proj-1"] })],
    },
    Effect.fn(function* (event) {
      const turns = [...event.earlier, event].flatMap((each) =>
        each.type === "thread.run_settled" && each.outcome !== "cancelled" ? [each.runId] : [],
      );
      if (turns.length === 0) return yield* skip("only cancelled turns");
      yield* agent("digest", {
        project: "proj-2",
        brief: `Sum up these turns of thread ${event.threadId}: ${turns.join(", ")}`,
      });
    }),
  ),
];
