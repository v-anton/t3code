// oxlint-disable effecttsgo/global-timers -- Playwright calls run outside the Effect runtime.
// Checks one page that nobody else can reach, for work with no person or agent looking on.
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import * as Schema from "effect/Schema";
import type { Page } from "playwright-core";

import * as ServerBrowserPage from "./ServerBrowserPage.ts";

// With the time a stuck page takes on top, still inside the 15 s a step has when workflows reload.
const DEFAULT_TIMEOUT_MS = 10_000;
// A framework throws from its first tasks, just after `load`.
const LATE_ERRORS_MS = 500;
const PROBE_MS = 300;
const MAX_ERRORS_SHOWN = 3;
const MAX_DETAIL = 1_000;
const MAX_URL = 2_048;

export interface PreviewVerifyInput {
  readonly url: string;
  readonly expect?: {
    readonly text?: string;
    /** Something on the page matches, whether or not it can be seen. */
    readonly selector?: string;
    /** Without it, anything below 400 will do. */
    readonly status?: number;
    readonly noConsoleErrors?: boolean;
  };
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly timeoutMs?: number;
}

const PreviewCheck = Schema.Struct({
  check: Schema.Literals(["load", "status", "text", "selector", "consoleErrors"]),
  ok: Schema.Boolean,
  detail: Schema.optional(Schema.String),
});
type PreviewCheck = typeof PreviewCheck.Type;

/** What a page that was tried turned out to be. `ok` when every check held. */
export const PreviewResult = Schema.Struct({
  ok: Schema.Boolean,
  /** Where the browser ended up, without any credentials. */
  url: Schema.String,
  status: Schema.NullOr(Schema.Number),
  /** A PNG on the server, or null when no page loaded. */
  screenshotPath: Schema.NullOr(Schema.String),
  checks: Schema.Array(PreviewCheck),
});
export type PreviewResult = typeof PreviewResult.Type;

/** The page could not be checked, which says nothing about the page. */
export class PreviewVerifyError extends Schema.TaggedError<PreviewVerifyError>()(
  "PreviewVerifyError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The page could not be checked";
  }
}

const isOperationError = Schema.is(ServerBrowserPage.ServerBrowserOperationError);

const withoutCredentials = (address: string) => {
  const url = new URL(address);
  url.username = "";
  url.password = "";
  return ServerBrowserPage.withoutDataPayload(url.href).slice(0, MAX_URL);
};

const loadFailure = (cause: unknown, timeoutMs: number) => {
  const text = cause instanceof Error ? cause.message : String(cause);
  if (/ERR_[A-Z\d_]+/.test(text)) return ServerBrowserPage.parseNetError(text).description;
  if (text.includes("Download is starting")) return "the address is a download, not a page";
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return `no answer within ${timeoutMs} ms`;
  }
  return text.split("\n")[0]!.slice(0, MAX_DETAIL);
};

const statusCheck = (status: number | null, wanted: number | undefined): PreviewCheck => {
  const ok = status !== null && (wanted === undefined ? status < 400 : status === wanted);
  return ok
    ? { check: "status", ok }
    : { check: "status", ok, detail: `got ${status}, not ${wanted ?? "one below 400"}` };
};

const errorsCheck = (errors: ReadonlyArray<string>, loaded: boolean): PreviewCheck => {
  if (errors.length > 0) {
    const shown = errors.slice(0, MAX_ERRORS_SHOWN).join(" | ");
    return {
      check: "consoleErrors",
      ok: false,
      detail: `${errors.length}: ${shown}`.slice(0, MAX_DETAIL),
    };
  }
  return loaded
    ? { check: "consoleErrors", ok: true }
    : { check: "consoleErrors", ok: false, detail: "the page never finished loading" };
};

/** Whether all of these are on the page at one moment, before `timeoutMs` is over. */
const shows = (
  page: Page,
  wanted: { readonly text?: string; readonly selector?: string },
  timeoutMs: number,
) =>
  ServerBrowserPage.waitFor(page, { ...wanted, timeoutMs }).then(
    () => true,
    (cause: unknown) => {
      if (isOperationError(cause)) return false;
      throw cause;
    },
  );

/**
 * Opens the address in `page`, which must be fresh, and checks it. Rejects when the browser fails
 * or the input makes no sense; whatever the page does wrong is in the result.
 */
export const verifyPage = async (
  page: Page,
  input: PreviewVerifyInput,
): Promise<{
  readonly result: Omit<PreviewResult, "screenshotPath">;
  readonly png?: Uint8Array;
}> => {
  const address = normalizePreviewUrl(input.url);
  const { text, selector, status: wantedStatus, noConsoleErrors } = input.expect ?? {};
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const left = () => Math.max(1, Math.round(deadline - performance.now()));

  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(ServerBrowserPage.consoleText(message));
  });
  page.on("pageerror", (error) => errors.push(`Uncaught ${String(error)}`));
  const loaded = page.waitForEvent("load", { timeout: timeoutMs }).then(
    () => true,
    () => false,
  );

  let status: number | null = null;
  const checks: PreviewCheck[] = [];
  try {
    const response = await page.goto(address, { waitUntil: "commit", timeout: timeoutMs });
    status = response?.status() ?? null;
    checks.push({ check: "load", ok: true }, statusCheck(status, wantedStatus));
  } catch (cause) {
    if (page.isClosed()) throw cause;
    checks.push({ check: "load", ok: false, detail: loadFailure(cause, timeoutMs) });
    return { result: { ok: false, url: withoutCredentials(address), status, checks } };
  }

  const wanted = [
    ...(text === undefined ? [] : [{ check: "text" as const, on: { text } }]),
    ...(selector === undefined ? [] : [{ check: "selector" as const, on: { selector } }]),
  ];
  if (wanted.length > 0) {
    const all = await shows(page, Object.assign({}, ...wanted.map(({ on }) => on)), left());
    for (const { check, on } of wanted) {
      const ok = all || (await shows(page, on, PROBE_MS));
      const detail = `not on the page after ${timeoutMs} ms`;
      checks.push(ok ? { check, ok } : { check, ok, detail });
    }
  }
  if (noConsoleErrors === true) {
    const finished = await loaded;
    if (finished) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(LATE_ERRORS_MS, left())));
    }
    checks.push(errorsCheck(errors, finished));
  }

  const png = await page
    .context()
    .newCDPSession(page)
    .then((cdp) => ServerBrowserPage.captureViewport(cdp, { format: "png" }))
    .catch(() => undefined);
  // A page that is stuck gives no picture; one that is gone took its answers with it.
  if (page.isClosed()) throw new Error("The browser closed the page while it was being checked.");
  return {
    result: {
      ok: checks.every((check) => check.ok),
      url: withoutCredentials(page.url()),
      status,
      checks,
    },
    ...(png === undefined ? {} : { png: Buffer.from(png, "base64") }),
  };
};
