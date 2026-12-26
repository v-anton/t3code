import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { limitsPaths } from "@t3tools/shared/capabilityProfile";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

const INVALID_PAGE_ERRORS = new Set([
  "HtmlRenderFileError",
  "HtmlRenderFileNotFoundError",
  "HtmlRenderFileTooLargeError",
  "HtmlRenderImagesNotFoundError",
  "HtmlRenderImageTooLargeError",
  "HtmlRenderPageTooLargeError",
  "HtmlRenderViewportHeightError",
]);

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  error._tag === "HtmlRenderOutsideWorkspaceError"
    ? ToolFailures.profileRefusal(error.message, "workspace_paths")
    : new OrchestratorMcpFailure({
        code:
          error._tag === "HtmlRenderLocalImagesDeniedError"
            ? "capability_denied"
            : INVALID_PAGE_ERRORS.has(error._tag)
              ? "invalid_request"
              : "orchestration_error",
        message: error.message,
      });

interface PageInput {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}

/** The folder a caller's profile keeps T3 tools' files to, or undefined when it does not. */
const allowedFolder = Effect.fn("HtmlToolkit.allowedFolder")(function* () {
  const { profiled } = yield* McpInvocationContext.McpInvocationContext;
  if (profiled === undefined || limitsPaths(profiled.ceiling) === undefined) return undefined;
  const { workspace } = profiled;
  if (workspace !== undefined && workspace.worktreePath !== null) return workspace.worktreePath;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const project =
    workspace === undefined
      ? Option.none()
      : yield* projects.get(workspace.projectId).pipe(Effect.mapError(unavailable));
  if (Option.isSome(project)) return project.value.workspaceRoot;
  return yield* ToolFailures.profileRefusal(
    "This thread's T3 tool profile keeps T3 tools to files in its workspace, and T3 Code could not find that folder. Tell the user.",
    "workspace_paths",
  );
});

// The server reads the file, and each local image the page names, for the caller, so only a thread
// that reads files without asking may pass a path or name a local image; a supervised thread
// passes the HTML and image data its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: PageInput) {
  const { limits } = yield* loadCaller();
  const localImages = limits.runtimeMode === "full-access";
  const files = { localImages, within: localImages ? yield* allowedFolder() : undefined };
  // Some models fill the unused html with a space and repeat the call when it is refused.
  const html = input.path !== undefined && input.html?.trim() === "" ? undefined : input.html;
  if (html !== undefined && input.path === undefined) {
    return { html, ...files };
  }
  if (input.path === undefined || html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  if (!localImages) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return { path: input.path, ...files };
});

const inspectPage = Effect.fn("HtmlToolkit.inspectPage")(function* (input: PageInput) {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const source = yield* pageSource(input);
  return yield* htmlRender.inspect(source).pipe(Effect.mapError(toFailure));
});

const handlers = {
  // Local-file access limits this host browser to T3-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({
          ...source,
          threadId: scope.thread?.threadId,
          width: input.width,
          appearance: input.appearance,
        })
        .pipe(Effect.mapError(toFailure));
      return {
        ...preview,
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller("own-thread", (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRender: reference,
        message:
          "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer("html", HtmlPreviewToolkit, {
  html_preview: McpToolAccess.withFacts(handlers.html_preview, inspectPage),
});

export const layerRender = McpToolAccess.toLayer("html", HtmlRenderToolkit, {
  html_render: McpToolAccess.withFacts(handlers.html_render, inspectPage),
});
