import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import type { MemoryScope } from "@t3tools/contracts/memory";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MemoryService from "./MemoryService.ts";

/**
 * Where a project's memories live, or undefined for a deleted project. Checkouts of one repository
 * share a scope; a folder without a remote has its own. Fails while Git cannot answer, because a
 * guess would save a repository's memories where its other threads never look.
 */
export const resolveMemoryProject = Effect.fn("resolveMemoryProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const path = yield* Path.Path;
  const project = Option.getOrUndefined(yield* projects.get(projectId));
  if (project === undefined) return undefined;
  const identity = yield* identities.resolve(project.workspaceRoot);
  if (identity === null) {
    return {
      scopeKey: normalizeProjectPathForComparison(project.workspaceRoot),
      rootPath: project.workspaceRoot,
    };
  }
  // Unlike `canonicalKey`, the grouping key survives adding an `upstream` remote.
  const scopeKey = repositoryGroupingKeyOf(identity);
  const rootPath = identity.rootPath ?? project.workspaceRoot;
  const cwdPath = path.relative(rootPath, project.workspaceRoot);
  const isSubfolder = cwdPath !== "" && !cwdPath.startsWith("..") && !path.isAbsolute(cwdPath);
  return { scopeKey, rootPath, ...(isSubfolder ? { cwdPath } : {}) };
});

// The hash keeps apart keys that read the same once their punctuation is gone.
const exportFileName = Effect.fn("exportFileName")(function* (scopeKey: string) {
  const digester = yield* Digest.Digest;
  const name = scopeKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(-60)
    .replace(/^-|-$/gu, "");
  const hash = yield* digester.digest(Digest.sha256, new TextEncoder().encode(scopeKey));
  return `${name}-${Hex.encode(hash).slice(0, 8)}.md`;
});

/** The Markdown copy of a project's memories, or of every project's without a `scopeKey`. */
export const memoryMarkdownPath = Effect.fn("memoryMarkdownPath")(function* (scopeKey?: string) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const name = scopeKey === undefined ? "all-memories.md" : yield* exportFileName(scopeKey);
  return path.join(baseDir, "memory", name);
});

/** Refreshes a project's Markdown copy when the user turned it on. The database stays the source. */
export const exportMemoryMarkdown = Effect.fn("exportMemoryMarkdown")(
  function* (scopeKey: string) {
    const settings = yield* ServerSettings.ServerSettingsService;
    if (!(yield* settings.getSettings).memory.markdownExportEnabled) return;
    const memories = yield* MemoryService.MemoryService;
    yield* memories.exportMarkdown({
      scopeKey,
      outputPath: yield* memoryMarkdownPath(scopeKey),
    });
  },
  Effect.catch((cause) => Effect.logWarning("Could not export memories to Markdown", { cause })),
);

/** Refreshes every copy that shows a changed memory. A global one is in each project's. */
export const exportChangedMemory = Effect.fn("exportChangedMemory")(
  function* (scope: MemoryScope) {
    const memories = yield* MemoryService.MemoryService;
    const scopeKeys = scope.type === "global" ? yield* memories.listScopeKeys : [scope.scopeKey];
    yield* Effect.forEach(scopeKeys, exportMemoryMarkdown, { discard: true });
  },
  Effect.catch((cause) => Effect.logWarning("Could not export memories to Markdown", { cause })),
);
