import type { MemoryNativeSource } from "@t3tools/contracts/memory";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

/**
 * Where an agent keeps the memories it writes for itself. Codex has one folder per home, and
 * Claude has one per repository, named after the path of its root.
 */
export const nativeMemoryDir = Effect.fn("nativeMemoryDir")(function* (
  source: MemoryNativeSource,
  repositoryRoot: string,
) {
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const configured = environment[source === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]?.trim();
  const agentHome = configured
    ? path.resolve(expandHomePath(configured, home))
    : path.join(home, `.${source}`);
  return source === "codex"
    ? path.join(agentHome, "memories")
    : path.join(agentHome, "projects", repositoryRoot.replace(/[^a-z0-9]/giu, "-"), "memory");
});
