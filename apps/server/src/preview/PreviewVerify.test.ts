import { chromium } from "playwright-core";
import { expect, it } from "vite-plus/test";

import { type PreviewVerifyInput, verifyPage } from "./PreviewVerify.ts";

const WELCOME = "<h1>Welcome</h1>";
const PAGES: Record<string, { readonly status: number; readonly body: string }> = {
  "/good": { status: 200, body: WELCOME },
  "/broken": { status: 500, body: WELCOME },
  "/throws": { status: 200, body: `${WELCOME}<script>throw new Error("no data")</script>` },
};

it("a page passes only when it loaded and every check held", async () => {
  await using browser = await chromium.launch({ headless: true });
  const verify = async (path: string, input: Omit<PreviewVerifyInput, "url"> = {}) => {
    await using context = await browser.newContext();
    await context.route("**/*", (route) => {
      const page = PAGES[new URL(route.request().url()).pathname];
      return page === undefined
        ? route.abort("connectionrefused")
        : route.fulfill({ ...page, contentType: "text/html" });
    });
    const { result, png } = await verifyPage(await context.newPage(), {
      url: `http://site.test${path}`,
      ...input,
    });
    return {
      ok: result.ok,
      failed: result.checks.filter((check) => !check.ok).map(({ check }) => check),
      pictured: png !== undefined,
    };
  };

  const expected = { text: "Welcome", noConsoleErrors: true };
  expect(await verify("/good", { expect: expected })).toEqual({
    ok: true,
    failed: [],
    pictured: true,
  });
  expect(await verify("/broken", { expect: { text: "Welcome" } })).toEqual({
    ok: false,
    failed: ["status"],
    pictured: true,
  });
  expect(await verify("/throws", { expect: expected })).toEqual({
    ok: false,
    failed: ["consoleErrors"],
    pictured: true,
  });
  expect(await verify("/down")).toEqual({ ok: false, failed: ["load"], pictured: false });
  expect((await verify("/good", { expect: { text: "Goodbye" }, timeoutMs: 1_000 })).ok).toBe(false);
});
