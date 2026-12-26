import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as WebhookIngress from "../src/scheduledTasks/WebhookIngress.ts";
import * as WorkflowHooks from "../src/workflows/WorkflowHooks.ts";

/** What the workflow engine takes requests through, over the database provided to it. */
export const layerWorkflowHooks = Layer.merge(WebhookIngress.layer, WorkflowHooks.layer).pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest("/repo", { prefix: "t3-workflow-hooks-" })),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
