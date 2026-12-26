import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import {
  automaticFeedbackNote,
  FEEDBACK_CLI_CLIENT_LABEL,
} from "../../../feedback/FeedbackReport.ts";
import * as Feedback from "../../../feedback/FeedbackService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FeedbackToolkit } from "./tools.ts";

const callerOf = (scope: McpInvocationContext.McpInvocationScope): Feedback.FeedbackCaller => ({
  source: scope.client?.label === FEEDBACK_CLI_CLIENT_LABEL ? "cli" : "mcp",
  ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
});

const failed = (error: Effect.Error<ReturnType<Feedback.FeedbackService["Service"]["submit"]>>) =>
  new OrchestratorMcpFailure({
    code: error._tag === "FeedbackStorageError" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

export const layer = McpToolAccess.toLayer("feedback", FeedbackToolkit, {
  t3_feedback: McpToolAccess.withFacts(
    McpToolAccess.writes(
      "external",
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const feedback = yield* Feedback.FeedbackService;
          return yield* feedback.submit(input, callerOf(scope)).pipe(
            Effect.map((outcome) =>
              "status" in outcome
                ? outcome
                : {
                    ...outcome,
                    ...(outcome.source === "mcp"
                      ? { note: automaticFeedbackNote(outcome.sent) }
                      : {}),
                    trace:
                      outcome.trace === null
                        ? null
                        : {
                            turns: outcome.trace.turns,
                            textTurns: outcome.trace.textTurns,
                            truncated: outcome.trace.truncated,
                          },
                  },
            ),
            Effect.mapError(failed),
          );
        }),
      { linkedCallers: { refused: "submit feedback" } },
    ),
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const feedback = yield* Feedback.FeedbackService;
        const asks = yield* feedback.asksUser(input, callerOf(scope)).pipe(Effect.mapError(failed));
        return asks
          ? { approval: "T3 Code shows the user this report, and sends it only if they agree." }
          : {};
      }),
  ),
});
