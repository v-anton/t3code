// The mistake the case is there to catch: the run stands for several turns and reads one.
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
      if (event.type !== "thread.run_settled" || event.outcome === "cancelled") {
        return yield* skip("cancelled");
      }
      yield* agent("digest", {
        project: "proj-2",
        brief: `Sum up turn ${event.runId} of thread ${event.threadId}.`,
      });
    }),
  ),
];
