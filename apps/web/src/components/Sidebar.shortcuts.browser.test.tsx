import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next", when: "!previewFocus && !previewOpen" },
    { key: "mod+1", command: "thread.jump.1", when: "!previewFocus" },
    { key: "ctrl+e", command: "thread.next", when: "!terminalFocus" },
    { key: "ctrl+q", command: "thread.previous", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

it("keeps custom thread shortcuts working after the composer takes focus", async () => {
  const first = threadWithHistory("thread-a", 1);
  const second = threadWithHistory("thread-b", 1);
  const third = threadWithHistory("thread-c", 1);
  const threads = [first, second, third];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  await using app = await openApp(path(first.id));
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(third.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}q{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await userEvent.keyboard("{Control>}e{/Control}");
    expect(app.router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  expect(app.router.history.location.pathname).toBe(path(second.id));
});

it("snoozes a thread until its pull request changes, only where it has one", async () => {
  const waiting = {
    ...threadWithHistory("thread-with-pr", 1),
    pullRequests: [
      {
        host: "github.com",
        repository: "example/repo",
        number: 42,
        url: "https://github.com/example/repo/pull/42",
        source: "manual" as const,
        linkedAt: "2026-03-17T19:12:28.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  };
  const plain = threadWithHistory("thread-without-pr", 1);
  using _environment = installFakeEnvironment([waiting, plain], { acceptCommands: true });
  await page.viewport(1400, 900);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${waiting.id}`);
  const openSnoozeMenu = async (threadId: string) => {
    const row = page.getByTestId("sidebar-row-card").filter({ hasText: threadId });
    await userEvent.hover(row);
    await userEvent.click(row.getByRole("button", { name: "Snooze thread" }));
    await expect.element(page.getByRole("menuitem", { name: /Custom/ })).toBeVisible();
  };
  const option = page.getByRole("menuitem", { name: /Until pull request changes/ });

  await openSnoozeMenu(plain.id);
  expect(option.elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");

  await openSnoozeMenu(waiting.id);
  await userEvent.click(option);
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.snooze",
        threadId: waiting.id,
        untilPullRequestChanges: true,
      }),
    ),
  );
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${waiting.id}` });
  await expect.element(page.getByText("Snoozed until pull request changes")).toBeVisible();
});
