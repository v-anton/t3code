import { MemoryId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  MemoryCard,
  MemoryKind,
  MemoryRecord,
  MemorySaveInput,
  MemorySearchInput,
} from "@t3tools/contracts/memory";
import { clampedPositiveInt, OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Digest from "effect/crypto/Digest";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerConfig from "../../../config.ts";
import * as MemoryService from "../../../memory/MemoryService.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const saved = MemorySaveInput.fields;

const MemoryTool = Tool.make("t3_memory", {
  description:
    "Facts kept across threads and agents. search by `query` before you ask or rediscover; get full text by `ids`. save a lasting preference, decision, pitfall or fact (`title`, `summary`, `kind`); `supersedesId` replaces an outdated one. Never save secrets or task progress. forget by `id`.",
  parameters: Schema.Struct({
    action: Schema.Literals(["search", "get", "save", "forget"]),
    query: Schema.optional(MemorySearchInput.fields.query),
    limit: Schema.optional(clampedPositiveInt(10)),
    ids: Schema.optional(
      Schema.Array(MemoryId).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
    ),
    scope: Schema.optional(Schema.Literals(["project", "global", "path"])),
    pathPrefix: Schema.optional(TrimmedNonEmptyString).annotate({
      description: "Folder, relative to the repository.",
    }),
    kind: Schema.optional(MemoryKind),
    // Trimmed strings advertise no `maxLength`, so the model learns the limits here.
    title: Schema.optional(saved.title).annotate({ description: "Max 120 characters." }),
    summary: Schema.optional(saved.summary).annotate({ description: "Max 240." }),
    body: Schema.optional(saved.body).annotate({ description: "Details, max 4000." }),
    symbols: Schema.optional(saved.symbols.schema),
    cues: Schema.optional(saved.cues.schema).annotate({
      description: "Other words to find it by.",
    }),
    pinned: Schema.optional(Schema.Boolean),
    supersedesId: Schema.optional(MemoryId),
    id: Schema.optional(MemoryId),
    reason: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
  }),
  success: Schema.Union([
    Schema.Struct({
      hits: Schema.Array(Schema.Struct({ ...MemoryCard.fields, score: Schema.Finite })),
    }),
    Schema.Struct({ memories: Schema.Array(MemoryRecord) }),
    Schema.Struct({
      outcome: Schema.Literals(["created", "deduplicated", "superseded"]),
      memory: MemoryCard,
    }),
    Schema.Struct({ retracted: Schema.Literal(true), id: MemoryId }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    Digest.Digest,
    McpInvocationContext.McpInvocationContext,
    MemoryService.MemoryService,
    Path.Path,
    ProjectionStore.ProjectionStoreV2,
    ProjectStore.ProjectStoreV2,
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Read or update T3 Code memory")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileMemoryOff);

export const MemoryToolkit = Toolkit.make(MemoryTool);
