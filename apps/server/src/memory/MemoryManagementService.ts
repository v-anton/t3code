import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  MemoryExportMarkdownRpcInput,
  MemoryExportMarkdownRpcResult,
  MemoryImportNativeRpcInput,
  MemoryImportNativeRpcResult,
  MemoryListRpcInput,
  MemoryListRpcResult,
  MemoryRetractRpcInput,
  MemoryRetractRpcResult,
  MemorySaveRpcInput,
  MemorySaveRpcResult,
  MemoryScope,
  MemorySearchRpcInput,
  MemorySearchRpcResult,
  MemoryUpdateRpcInput,
  MemoryUpdateRpcResult,
} from "@t3tools/contracts/memory";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ProjectStoreV2Error } from "../orchestration-v2/ProjectStore.ts";
import type { RepositoryIdentityUnavailableError } from "../project/RepositoryIdentityResolver.ts";
import { exportChangedMemory, memoryMarkdownPath, resolveMemoryProject } from "./memoryScope.ts";
import * as MemoryService from "./MemoryService.ts";
import { nativeMemoryDir } from "./nativeMemoryDir.ts";

export class MemoryProjectNotFoundError extends Schema.TaggedError<MemoryProjectNotFoundError>()(
  "MemoryProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return "This project was not found.";
  }
}

export class MemoryImportProjectRequiredError extends Schema.TaggedError<MemoryImportProjectRequiredError>()(
  "MemoryImportProjectRequiredError",
  {},
) {
  override get message(): string {
    return "Claude keeps separate memories for each project. Choose a project or a folder to import from.";
  }
}

export class MemoryImportPathError extends Schema.TaggedError<MemoryImportPathError>()(
  "MemoryImportPathError",
  { sourcePath: Schema.String },
) {
  override get message(): string {
    return "The folder to import from must be an absolute path.";
  }
}

export type MemoryManagementError =
  | MemoryService.MemoryStorageError
  | MemoryService.MemoryNotFoundError
  | MemoryService.MemoryIoError
  | MemoryProjectNotFoundError
  | MemoryImportProjectRequiredError
  | MemoryImportPathError
  | ProjectStoreV2Error
  | RepositoryIdentityUnavailableError;

/**
 * What the user does with memories from a client. It takes a project where `MemoryService` takes a
 * scope key, records the user as the author, and keeps the Markdown copies current. It works while
 * the Labs setting is off, so the user can still see and remove what was stored.
 */
export class MemoryManagementService extends Context.Service<
  MemoryManagementService,
  {
    readonly list: (
      input: MemoryListRpcInput,
    ) => Effect.Effect<MemoryListRpcResult, MemoryManagementError>;
    readonly search: (
      input: MemorySearchRpcInput,
    ) => Effect.Effect<MemorySearchRpcResult, MemoryManagementError>;
    readonly save: (
      input: MemorySaveRpcInput,
    ) => Effect.Effect<MemorySaveRpcResult, MemoryManagementError>;
    readonly update: (
      input: MemoryUpdateRpcInput,
    ) => Effect.Effect<MemoryUpdateRpcResult, MemoryManagementError>;
    readonly retract: (
      input: MemoryRetractRpcInput,
    ) => Effect.Effect<MemoryRetractRpcResult, MemoryManagementError>;
    readonly importNative: (
      input: MemoryImportNativeRpcInput,
    ) => Effect.Effect<MemoryImportNativeRpcResult, MemoryManagementError>;
    /** Runs even when automatic Markdown copies are off, because the user asked for this one. */
    readonly exportMarkdown: (
      input: MemoryExportMarkdownRpcInput,
    ) => Effect.Effect<MemoryExportMarkdownRpcResult, MemoryManagementError>;
  }
>()("t3/memory/MemoryManagementService") {}

const USER_ACTOR = "user";

const make = Effect.gen(function* () {
  const memories = yield* MemoryService.MemoryService;
  const path = yield* Path.Path;
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof resolveMemoryProject>>
    | Effect.Services<ReturnType<typeof exportChangedMemory>>
    | Effect.Services<ReturnType<typeof memoryMarkdownPath>>
  >();

  const requireProject = Effect.fn("MemoryManagementService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* resolveMemoryProject(projectId);
    return project ?? (yield* new MemoryProjectNotFoundError({ projectId }));
  }, Effect.provide(context));

  const readScope = Effect.fn("MemoryManagementService.readScope")(function* (
    input: Pick<MemoryListRpcInput, "projectId" | "scopeKey">,
  ): Effect.fn.Return<
    { readonly scopeKey?: string; readonly cwdPath?: string },
    MemoryManagementError
  > {
    if (input.scopeKey !== undefined) return { scopeKey: input.scopeKey };
    if (input.projectId === undefined) return {};
    const { scopeKey, cwdPath } = yield* requireProject(input.projectId);
    return { scopeKey, ...(cwdPath === undefined ? {} : { cwdPath }) };
  });

  const saveScope = Effect.fn("MemoryManagementService.saveScope")(function* (
    input: MemorySaveRpcInput,
  ): Effect.fn.Return<MemoryScope, MemoryManagementError> {
    if ("scope" in input) return input.scope;
    if (input.scopeType === "global") return { type: "global" };
    const { scopeKey } = yield* requireProject(input.projectId);
    return "pathPrefix" in input
      ? { type: "path", scopeKey, pathPrefix: input.pathPrefix }
      : { type: "project", scopeKey };
  });

  const exportChanged = (scope: MemoryScope) =>
    exportChangedMemory(scope).pipe(Effect.provide(context));

  const importSourceDir = Effect.fn("MemoryManagementService.importSourceDir")(function* (
    { source, sourcePath }: MemoryImportNativeRpcInput,
    repositoryRoot: string | undefined,
  ) {
    if (sourcePath !== undefined) {
      const expanded = expandHomePath(sourcePath, yield* HostProcess.HomeDirectory);
      // A relative path would start from wherever the server happened to be launched.
      return path.isAbsolute(expanded)
        ? expanded
        : yield* new MemoryImportPathError({ sourcePath });
    }
    if (source === "claude" && repositoryRoot === undefined) {
      return yield* new MemoryImportProjectRequiredError();
    }
    return yield* nativeMemoryDir(source, repositoryRoot ?? "").pipe(Effect.provide(context));
  });

  return MemoryManagementService.of({
    list: Effect.fn("MemoryManagementService.list")(function* (input) {
      const { scopeKey } = yield* readScope(input);
      return {
        memories: yield* memories.list({
          ...input,
          ...(scopeKey === undefined ? {} : { scopeKey }),
        }),
        unreviewedCount: yield* memories.countUnreviewed(scopeKey),
        scopeKey: scopeKey ?? null,
      };
    }),
    search: Effect.fn("MemoryManagementService.search")(function* (input) {
      return { hits: yield* memories.search({ ...(yield* readScope(input)), ...input }) };
    }),
    save: Effect.fn("MemoryManagementService.save")(function* (input) {
      const scope = yield* saveScope(input);
      const result = yield* memories.save(
        { ...input, scope, origin: "user_ui" },
        { actor: USER_ACTOR },
      );
      if ("memory" in result) yield* exportChanged(result.memory.scope);
      return result;
    }),
    update: Effect.fn("MemoryManagementService.update")(function* (input) {
      const updated = yield* memories.update({ ...input, actor: USER_ACTOR });
      if ("outcome" in updated) return updated;
      yield* exportChanged(updated.scope);
      return { outcome: "updated", memory: updated } as const;
    }),
    retract: Effect.fn("MemoryManagementService.retract")(function* (input) {
      const memory = yield* memories.retract({ ...input, actor: USER_ACTOR });
      yield* exportChanged(memory.scope);
      return { memory };
    }),
    importNative: Effect.fn("MemoryManagementService.importNative")(function* (input) {
      const project =
        input.projectId === undefined ? undefined : yield* requireProject(input.projectId);
      const scope: MemoryScope =
        project === undefined
          ? { type: "global" }
          : { type: "project", scopeKey: project.scopeKey };
      const { imported, deduplicated, rejectedSecrets, skipped } = yield* memories.importNative({
        source: input.source,
        sourceDir: yield* importSourceDir(input, project?.rootPath),
        scope,
      });
      if (imported + deduplicated > 0) yield* exportChanged(scope);
      return { imported, deduplicated, skipped: skipped + rejectedSecrets };
    }),
    exportMarkdown: Effect.fn("MemoryManagementService.exportMarkdown")(function* (input) {
      const { scopeKey } = yield* readScope(input);
      return yield* memories.exportMarkdown({
        ...(scopeKey === undefined ? {} : { scopeKey }),
        outputPath: yield* memoryMarkdownPath(scopeKey).pipe(Effect.provide(context)),
      });
    }),
  });
});

export const layer = Layer.effect(MemoryManagementService, make);
