import {
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The routes load these lazily; their first transform would eat the test's timeout.
import "~/components/ChatView";
import "~/components/needsYou/NeedsYouPage";
import "~/index.css";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeDriver,
  type FakeThread,
  installFakeEnvironment,
  publishThreads,
  rejectPendingCommand,
  threadWithHistory,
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
    { key: "mod+i", command: "needsYou.open", when: "!terminalFocus" },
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

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 5, 20, 0, minute));

/** A thread that waits on the user since `minute`, with what it asks. */
function asking(
  name: string,
  minute: number,
  ask:
    | { readonly command: string }
    | { readonly question: string; readonly options: ReadonlyArray<string> },
): FakeThread {
  const id = RuntimeRequestId.make(`${name}-request`);
  const threadId = ThreadId.make(name);
  const nodeId = NodeId.make(id);
  const kind = "command" in ask ? ("command" as const) : ("user_input" as const);
  const item = {
    id: TurnItemId.make(id),
    threadId,
    runId: RunId.make(`${name}-run-0`),
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 9,
    status: "waiting" as const,
    title: null,
    startedAt: at(minute),
    completedAt: null,
    updatedAt: at(minute),
    requestId: id,
  };
  const history = threadWithHistory(name, 1);
  return {
    ...history,
    title: name,
    pendingRuntimeRequest: { id, kind, createdAt: at(minute) },
    runtimeRequests: [
      {
        id,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at(minute),
        resolvedAt: null,
        ...("command" in ask
          ? { responseCapability: { type: "live", providerSessionId: "session" } }
          : {}),
      } as OrchestrationV2RuntimeRequest,
    ],
    items: [
      ...history.items,
      ("command" in ask
        ? { ...item, type: "approval_request", requestKind: "command", prompt: ask.command }
        : {
            ...item,
            type: "user_input_request",
            questions: [
              {
                id: "q",
                header: "Choice",
                question: ask.question,
                options: ask.options.map((label) => ({ label, description: label })),
              },
            ],
          }) as OrchestrationV2TurnItem,
    ],
  };
}

const answers = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "runtime-request.respond" ? [command] : [],
  );
const shows = (title: string) =>
  expect
    .element(page.getByRole("option", { selected: true, name: title, exact: false }))
    .toBeVisible();
const list = () => page.getByRole("listbox", { name: "Needs you" });
const enabled = (name: string) =>
  expect.element(page.getByRole("button", { name, exact: false })).toBeEnabled();

it("clears a mixed list from the keyboard", async () => {
  let snapshot: WorkflowRunsSnapshot = {
    workflows: [],
    runs: [],
    questions: [
      {
        runId: "release",
        name: "ship",
        request: { title: "Ship it?", choices: ["Yes", "No"] },
        askedAt: "2026-06-20T00:03:00.000Z",
        thread: null,
      },
    ],
  };
  const decided: unknown[] = [];
  using _counts = answerRpc(WS_METHODS.workflowsCounts, () =>
    Stream.concat(
      Stream.make({ needsYou: snapshot.questions.length, active: 1, total: 1 }),
      Stream.never,
    ),
  );
  using _runs = answerRpc(WS_METHODS.workflowsSubscribe, () =>
    Stream.concat(Stream.make(snapshot), Stream.never),
  );
  using _answer = answerRpc(WS_METHODS.workflowsAnswer, (input) =>
    Effect.sync(() => {
      decided.push(input);
      snapshot = { ...snapshot, questions: [] };
    }),
  );
  using _environment = installFakeEnvironment(
    [
      asking("Deploy", 1, { command: "pnpm deploy" }),
      asking("Naming", 2, { question: "Which name?", options: ["Queue", "Inbox"] }),
    ],
    { acceptCommands: true, settings: { workflowsEnabled: true } },
  );
  await page.viewport(1280, 800);
  await using app = await openApp("/");
  await expect.element(page.getByRole("button", { name: "Needs you, 3 waiting" })).toBeVisible();

  await userEvent.keyboard("{ControlOrMeta>}i{/ControlOrMeta}");
  await shows("Deploy");
  await enabled("Approve");
  await userEvent.keyboard("a");
  await shows("Naming");
  await enabled("Inbox");
  await userEvent.keyboard("2");
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await shows("Ship it?");
  await enabled("Yes");
  await userEvent.keyboard("1");
  expect(decided).toEqual([]);
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await expect.element(page.getByText("Nothing needs you")).toBeVisible();

  expect(answers()).toMatchObject([
    { requestId: "Deploy-request", decision: "accept" },
    { requestId: "Naming-request", answers: { q: "Inbox" } },
  ]);
  expect(decided).toMatchObject([{ runId: "release", choice: "Yes" }]);
  await vi.waitFor(() => expect(app.router.history.location.href).toBe("/needs-you"));
});

it("does not answer the next request with a key that is still held", async () => {
  using _environment = installFakeEnvironment(
    [asking("First", 1, { command: "ls" }), asking("Second", 2, { command: "rm -rf build" })],
    { acceptCommands: true },
  );
  await page.viewport(1280, 800);
  await using _app = await openApp("/needs-you");
  await shows("First");
  await enabled("Approve");

  await userEvent.keyboard("a");
  await shows("Second");
  await enabled("Approve");
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "a", code: "KeyA", repeat: true, bubbles: true }),
  );
  await enabled("Approve");
  expect(answers()).toMatchObject([{ requestId: "First-request" }]);

  await userEvent.keyboard("a");
  await expect.element(page.getByText("Nothing needs you")).toBeVisible();
  expect(answers()).toHaveLength(2);
});

it("keeps what was typed when the request is answered elsewhere", async () => {
  const other = asking("Other", 2, { command: "ls" });
  const naming = asking("Naming", 1, { question: "Which name?", options: ["Queue"] });
  using _environment = installFakeEnvironment([naming, other], { acceptCommands: true });
  await page.viewport(1280, 800);
  await using _app = await openApp("/needs-you");
  // Approvals come first, so the question is one step down.
  await shows("Other");
  await userEvent.keyboard("j");
  await shows("Naming");
  await userEvent.type(page.getByRole("textbox"), "Call it the desk, a and d and 1");
  expect(answers()).toEqual([]);

  publishThreads([threadWithHistory("Naming", 1), other]);
  await expect
    .element(page.getByText("This no longer waits for you", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("Call it the desk, a and d and 1").first()).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Copy" })).toBeVisible();
  await shows("Naming");

  await enabled("Next");
  await userEvent.click(page.getByRole("button", { name: "Next" }));
  await shows("Other");
  await expect.element(list()).toHaveFocus();
});

it("stays on a failed answer with its error and what was typed", async () => {
  using _environment = installFakeEnvironment(
    [
      asking("Label", 1, { question: "Which label?", options: [] }),
      asking("Later", 2, { question: "Which day?", options: ["Monday"] }),
    ],
    { acceptCommands: true, holdCommand: (command) => command.type === "runtime-request.respond" },
  );
  await page.viewport(1280, 800);
  await using _app = await openApp("/needs-you");
  await shows("Label");
  await userEvent.type(page.getByRole("textbox"), "Desk");
  await enabled("Submit answer");
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await vi.waitFor(() => expect(answers()).toHaveLength(1));
  await rejectPendingCommand("The agent is restarting.");

  await expect.element(page.getByRole("alert")).toHaveTextContent("The agent is restarting.");
  await shows("Label");
  await expect.element(page.getByRole("textbox")).toHaveValue("Desk");
  await userEvent.click(page.getByRole("button", { name: "Try again" }));
  await vi.waitFor(() => expect(answers()).toHaveLength(2));
  expect(answers()[1]).toMatchObject({ answers: { q: "Desk" } });
});
