// Web pages as a workflow file checks them, for inside `step` or `onEnd`.
import { PreviewViewportSize } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as PreviewVerify from "../preview/PreviewVerify.ts";
import { checkOptions, checkText } from "./options.ts";

const LONGEST_TIMEOUT_MS = 60_000;
const isViewport = Schema.is(PreviewViewportSize);

/** The server's own browser, as much of it as a step may use. */
export class WorkflowPreview extends Context.Service<
  WorkflowPreview,
  {
    readonly verify: (
      input: PreviewVerify.PreviewVerifyInput,
    ) => Effect.Effect<PreviewVerify.PreviewResult, PreviewVerify.PreviewVerifyError>;
  }
>()("t3/workflows/previewApi/WorkflowPreview") {}

/** For an engine with no browser behind it: every call says so. */
export const unavailable = WorkflowPreview.of({
  verify: Effect.fnUntraced(function* () {
    return yield* new PreviewVerify.PreviewVerifyError({
      cause: "Workflows have no browser on this engine.",
    });
  }),
});

export const preview = {
  /**
   * Open a page in the server's headless browser and check it, with no agent and in no tab. A page
   * that is down or wrong is a result with `ok: false`; the step fails only when there was no way
   * to check, as while the browser is being installed.
   */
  verify: Effect.fnUntraced(function* (input: PreviewVerify.PreviewVerifyInput) {
    checkOptions("preview.verify", input, ["url", "expect", "viewport", "timeoutMs"]);
    checkText("preview.verify's `url`", input.url);
    const { expect, viewport, timeoutMs } = input;
    checkOptions("preview.verify's `expect`", expect, [
      "text",
      "selector",
      "status",
      "noConsoleErrors",
    ]);
    // One that is there and holds nothing would pass as if it had been checked.
    if (expect !== undefined && "text" in expect) {
      checkText("preview.verify's `expect.text`", expect.text);
    }
    if (expect !== undefined && "selector" in expect) {
      checkText("preview.verify's `expect.selector`", expect.selector);
    }
    if (viewport !== undefined && !isViewport(viewport)) {
      throw new Error("preview.verify's `viewport` is a `width` and `height` from 240 to 3840.");
    }
    if (timeoutMs !== undefined && !(timeoutMs > 0 && timeoutMs <= LONGEST_TIMEOUT_MS)) {
      throw new Error(
        `preview.verify's \`timeoutMs\` is from 1 to ${LONGEST_TIMEOUT_MS}, not ${String(timeoutMs)}.`,
      );
    }
    return yield* (yield* WorkflowPreview).verify(input);
  }),
};
