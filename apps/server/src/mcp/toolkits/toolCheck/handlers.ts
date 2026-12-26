import type { OrchestratorMcpToolCheckResult } from "@t3tools/contracts/orchestratorMcp";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { ToolCheckToolkit } from "./tools.ts";

const CONTROLS: Readonly<Record<string, OrchestratorMcpToolCheckResult["decidedBy"]>> = {
  tool_profile: "tool_profile",
  workspace_paths: "workspace_paths",
  runtime_mode_escalation_denied: "permission_mode",
  interaction_mode_escalation_denied: "permission_mode",
  invalid_request: "arguments",
};

const verdictOf = (error: { readonly message: string }): OrchestratorMcpToolCheckResult => {
  const code = ToolFailures.declaredFailureCode(error);
  return code === "orchestration_error"
    ? { verdict: "unknown", reason: `T3 Code could not tell: ${error.message}` }
    : {
        verdict: "denied",
        decidedBy: (code === undefined ? undefined : CONTROLS[code]) ?? "access",
        reason: error.message,
      };
};

export const layer = McpToolAccess.toLayer(
  "orchestration",
  ToolCheckToolkit,
  Effect.gen(function* () {
    const servedTools = yield* McpToolAccess.ServedTools;
    const check = Effect.fn("ToolCheckToolkit.check")(function* (
      name: string,
      args: Readonly<Record<string, unknown>>,
    ): Effect.fn.Return<OrchestratorMcpToolCheckResult, never, McpToolAccess.InspectionServices> {
      const tool = resolveT3McpToolId(name) ?? name;
      const annotations = servedTools.annotationsOf(tool);
      if (annotations === undefined) {
        return {
          verdict: "unknown",
          decidedBy: "provider",
          reason: `${name} is not a T3 tool, so T3 Code does not decide about it. Your provider and its permission settings do.`,
        };
      }
      const declared = Context.get(annotations, McpToolAccess.ToolDeclaration);
      if (declared === undefined || !McpToolExposure.isToolRegistrationEnabled(annotations)) {
        return {
          verdict: "denied",
          decidedBy: "availability",
          reason: `T3 Code does not offer ${tool} here: a setting turns it off, or it is for another kind of caller.`,
        };
      }
      if (tool === McpToolExposure.TOOL_CALL && typeof args.name === "string") {
        return yield* check(args.name, Predicate.isObject(args.arguments) ? args.arguments : {});
      }
      return yield* declared.inspect(args).pipe(
        Effect.map(({ elsewhere, approval, path }): OrchestratorMcpToolCheckResult => {
          const resolved = path === undefined ? {} : { path };
          if (elsewhere === true) {
            return {
              verdict: "unknown",
              decidedBy: "linked_environment",
              reason: "Allowed here. The linked environment checks the call again.",
            };
          }
          return approval === undefined
            ? {
                verdict: "allowed",
                reason:
                  "T3 Code lets this call through. It can still fail for another reason, and your provider may ask first.",
                ...resolved,
              }
            : { verdict: "needs_approval", decidedBy: "approval", reason: approval, ...resolved };
        }),
        Effect.catch((error) => Effect.succeed(verdictOf(error))),
      );
    });
    return {
      t3_tool_check: McpToolAccess.reads(({ tool, arguments: args }) => check(tool, args ?? {})),
    };
  }),
);
