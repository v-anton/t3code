import { EnvironmentId, MemoryId } from "@t3tools/contracts/baseSchemas";
import type { MemoryRecord } from "@t3tools/contracts/memory";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { MemoryRow, type MemoryActions } from "./MemoryRow";

const at = "2026-12-20T00:00:00.000Z";
const memory: MemoryRecord = {
  id: MemoryId.make("memory"),
  scope: { type: "global" },
  kind: "preference",
  pinned: false,
  title: "Use pnpm",
  summary: "Install packages with pnpm.",
  body: "Install packages with pnpm.",
  symbols: [],
  cues: [],
  status: "active",
  supersededBy: null,
  confidence: 1,
  reinforcements: 0,
  origin: "user_ui",
  provenance: { threadId: null, runId: null, runOrdinal: null },
  reviewedAt: at,
  createdAt: at,
  updatedAt: at,
  lastRecalledAt: null,
};

it("forgets a memory only after the user confirms", async () => {
  const forget = vi.fn(async () => {});
  const actions: MemoryActions = {
    edit: () => {},
    togglePin: async () => {},
    markReviewed: async () => {},
    forget,
  };
  await using screen = await render(
    <>
      <MemoryRow
        environmentId={EnvironmentId.make("laptop")}
        memory={memory}
        actions={actions}
        canOperate
        showProject={false}
      />
      <ConfirmDialogHost />
    </>,
  );
  const askToForget = async () => {
    await screen.getByRole("button", { name: "Actions for Use pnpm" }).click();
    await page.getByRole("menuitem", { name: "Forget" }).click();
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
  };

  await askToForget();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(forget).not.toHaveBeenCalled();

  await askToForget();
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await vi.waitFor(() => expect(forget).toHaveBeenCalledExactlyOnceWith(memory));
});
