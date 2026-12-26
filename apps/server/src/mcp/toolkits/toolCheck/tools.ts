import {
  OrchestratorMcpFailure,
  OrchestratorMcpToolCheckInput,
  OrchestratorMcpToolCheckResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ToolCheckTool = Tool.make("t3_tool_check", {
  description:
    "Dry run: would T3 Code let you make this T3 tool call? Nothing runs. For when the user asks what you may do, not before ordinary calls. `unknown`: your provider decides, as for shell and native tools.",
  parameters: OrchestratorMcpToolCheckInput,
  success: OrchestratorMcpToolCheckResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Check a T3 tool call")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const ToolCheckToolkit = Toolkit.make(ToolCheckTool);
