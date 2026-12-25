import type { MemoryScope } from "@t3tools/contracts/memory";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { exportMemoryMarkdown, resolveMemoryProject } from "../../../memory/memoryScope.ts";
import * as MemoryService from "../../../memory/MemoryService.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MemoryToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const unavailable = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const memoryOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.filterOrFail(
    (scope) => scope.memory === true,
    () =>
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Universal memory is disabled in Settings → Labs.",
      }),
  ),
);

/** The calling thread and its project's scope, or undefined for a client outside a thread. */
const callerThread = Effect.fn("t3_memory.callerThread")(function* (
  scope: McpInvocationContext.McpInvocationScope,
) {
  if (scope.thread === undefined) return undefined;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const shell = yield* projections
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(unavailable));
  const project =
    shell === null
      ? undefined
      : yield* resolveMemoryProject(shell.projectId).pipe(Effect.mapError(unavailable));
  // Without its project, a search would reach every project's memories.
  if (shell === null || project === undefined) {
    return yield* invalid("The calling thread's project was not found.");
  }
  return { shell, project };
});

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  t3_memory: McpToolAccess.either(
    ({ action }) => action === "search" || action === "get",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* memoryOn;
        const memories = yield* MemoryService.MemoryService;
        if (input.action === "get") {
          const ids = yield* required(input.ids, "ids");
          const found = yield* memories
            .get(ids, { touchRecalled: true })
            .pipe(Effect.mapError(unavailable));
          // A forgotten memory stays stored for a while, and it may hold what the user wanted gone.
          return {
            memories: found.filter(
              ({ status }) => status !== "retracted" && status !== "rolled_back",
            ),
          };
        }
        const query = yield* required(input.query, "query");
        const caller = yield* callerThread(scope);
        const cwdPath = input.pathPrefix ?? caller?.project.cwdPath;
        const hits = yield* memories
          .search({
            query,
            ...(caller === undefined ? {} : { scopeKey: caller.project.scopeKey }),
            ...(cwdPath === undefined ? {} : { cwdPath }),
            ...(input.kind === undefined ? {} : { kind: input.kind }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          })
          .pipe(Effect.mapError(unavailable));
        return { hits: hits.map(({ card, score }) => ({ ...card, score })) };
      }),
    ),
    McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          const scope = yield* memoryOn;
          const memories = yield* MemoryService.MemoryService;
          if (input.action === "forget") {
            const id = yield* required(input.id, "id");
            const { scope: forgotten } = yield* memories
              .retract({
                id,
                actor: "agent",
                ...(input.reason === undefined ? {} : { reason: input.reason }),
              })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "MemoryNotFoundError"
                    ? invalid(error.message)
                    : unavailable(error),
                ),
              );
            // It is already forgotten, so a caller without a project must not fail the call.
            const exported =
              forgotten.type === "global"
                ? yield* callerThread(scope).pipe(
                    Effect.map((caller) => caller?.project.scopeKey),
                    Effect.orElseSucceed(() => undefined),
                  )
                : forgotten.scopeKey;
            if (exported !== undefined) yield* exportMemoryMarkdown(exported);
            return { retracted: true as const, id };
          }

          const title = yield* required(input.title, "title");
          const summary = yield* required(input.summary, "summary");
          const kind = yield* required(input.kind, "kind");
          const caller = yield* callerThread(scope);
          const scopeType =
            input.scope ??
            (caller === undefined ? "global" : input.pathPrefix === undefined ? "project" : "path");
          let memoryScope: MemoryScope = { type: "global" };
          if (scopeType !== "global") {
            if (caller === undefined) {
              return yield* invalid(
                "Only an agent in a project's thread can save project memories. Use the `global` scope.",
              );
            }
            const { scopeKey } = caller.project;
            memoryScope =
              scopeType === "project"
                ? { type: "project", scopeKey }
                : {
                    type: "path",
                    scopeKey,
                    pathPrefix: yield* required(input.pathPrefix, "pathPrefix"),
                  };
          }
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const run =
            caller === undefined || caller.shell.activeRunId === null
              ? undefined
              : yield* projections
                  .getRun(caller.shell.id, caller.shell.activeRunId)
                  .pipe(Effect.mapError(unavailable));
          const result = yield* memories
            .save(
              {
                scope: memoryScope,
                kind,
                title,
                summary,
                body: input.body ?? summary,
                origin: "inline",
                ...(input.symbols === undefined ? {} : { symbols: input.symbols }),
                ...(input.cues === undefined ? {} : { cues: input.cues }),
                ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
                ...(input.supersedesId === undefined ? {} : { supersedesId: input.supersedesId }),
                ...(caller === undefined
                  ? {}
                  : {
                      provenance: {
                        threadId: caller.shell.id,
                        runId: run?.id ?? null,
                        runOrdinal: run?.ordinal ?? null,
                      },
                    }),
              },
              { actor: "agent" },
            )
            .pipe(Effect.mapError(unavailable));
          if (result.outcome === "rejected_secret") {
            return yield* invalid(`Not saved: it contains ${result.reason}.`);
          }
          if (result.outcome === "skipped_rolled_back") {
            return yield* invalid("Not saved: the user rolled this run back.");
          }
          if (caller !== undefined) yield* exportMemoryMarkdown(caller.project.scopeKey);
          return { outcome: result.outcome, memory: result.memory };
        }),
      { linkedCallers: { refused: "change this environment's memories" } },
    ),
  ),
});
