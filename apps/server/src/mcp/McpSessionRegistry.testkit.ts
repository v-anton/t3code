import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpSessionRegistry from "./McpSessionRegistry.ts";

export const layer = Layer.succeed(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.McpSessionRegistry.of({
    issue: ({ threadId, providerInstanceId }) =>
      Effect.succeed({
        config: {
          t3: {
            environmentId: EnvironmentId.make("environment:mcp-test"),
            providerSessionId: `mcp-test:${threadId}`,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: `Bearer mcp-test:${threadId}`,
          },
          threadId,
          providerInstanceId,
          browserToolsAvailable: true,
        },
      }),
    resolve: () => Effect.undefined,
    touch: () => Effect.void,
    revokeProviderSession: () => Effect.void,
    revokeThread: () => Effect.void,
    revokeAll: Effect.void,
  }),
);
