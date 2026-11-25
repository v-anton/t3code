import { IssueTrackerKind } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AddAccountRow } from "./IssueTrackerSettings";

it("opens the form for a further account empty after one was added", async () => {
  const onAdd = vi.fn(async () => true);
  await using screen = await render(
    <AddAccountRow
      tracker={{
        tracker: IssueTrackerKind.make("jira"),
        displayName: "Jira",
        host: null,
        scopeNoun: "project",
        server: { label: "Server URL", placeholder: "https://jira.example.com" },
        credential: { label: "Personal access token", helpUrl: null },
        connected: true,
        account: "julius",
        detail: null,
        scopes: [],
      }}
      onAdd={onAdd}
    />,
  );
  const open = screen.getByRole("button", { name: "Add account" });

  await open.click();
  await userEvent.type(screen.getByLabelText("Server URL"), "https://jira2.corp");
  await userEvent.type(screen.getByLabelText("Personal access token"), "pat");
  await screen.getByRole("button", { name: "Connect" }).click();
  expect(onAdd).toHaveBeenCalledWith("pat", "https://jira2.corp");

  await open.click();
  await expect.element(screen.getByLabelText("Server URL")).toHaveValue("");
  await expect.element(screen.getByLabelText("Personal access token")).toHaveValue("");
});
