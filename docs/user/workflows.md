# Workflows

Workflows (Labs) are durable TypeScript scripts that chain agents, code steps, schedules, webhooks, issue/PR triggers, and human approvals into multi-stage runs that survive server restarts. Each completed step is checkpointed so restarts resume where they left off.

Use a **scheduled task** for a single prompt on a timer or webhook; use a **workflow** for multi-stage pipelines (e.g., triage → fix → approval → release).

## Enable workflows

Turn on **Settings → Labs → Workflows** on the server that will run them (or set `"workflowsEnabled": true` in `~/.t3/userdata/settings.json` on headless servers). Existing runs pause while disabled and resume when re-enabled.

## Create a workflow

Place `.ts` files in `~/.t3/workflows/` (or the path in `T3CODE_WORKFLOWS`). The server watches the folder and hot-reloads valid edits.

- **With an agent (recommended)**: Copy the [`t3-workflows` skill](https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md) into your agent's skills folder (e.g. `~/.claude/skills/` or `~/.agents/skills/`) and describe what you want.
- **Directly**: Edit files in `~/.t3/workflows/` or use **Definitions** on the Workflows page (**Open workflows** in the command palette; saving/deleting in the app requires terminal access).

Example (`~/.t3/workflows/release.ts`):

```ts
const { workflow, step, ask, stop, title } = T3;

export default workflow(
  "release",
  { version: 1, payload: Schema.Struct({ name: Schema.String }) },
  Effect.fn(function* (payload) {
    yield* title(`Release ${payload.name}`);
    const notes = yield* step("notes", { returns: Schema.String }, Effect.succeed("3 fixes"));
    const answer = yield* ask("ship", {
      title: `Ship ${payload.name}? ${notes}`,
      choices: ["Ship", "Hold"],
    });
    if (Option.isNone(answer) || answer.value.choice !== "Ship") return yield* stop("held back");
    return { shipped: payload.name };
  }),
);
```

- `T3`, `Effect`, `Schema`, and `Option` are globals—no imports needed.
- Filenames may use letters, digits, `-`, `_`, and `.`. Dot-files and subfolders are ignored (put shared helpers in a subfolder; edits to them reload the workflows that import them).
- **Versioning**: Keep older workflow versions defined while they have unfinished runs; bump `version` to deploy new steps alongside active runs.

## Wait for delegated work

If a later step needs the result of delegated work, give `T3.agent` a `returns` schema. In the `brief`, tell the agent to end its turn while it waits and call `t3_submit_output` when the result arrives.

Choose a `quiet` period longer than the expected wait. With `quiet: "20 minutes"`, the workflow can prompt the agent for a missing result after its thread has been idle for 20 minutes, even if a delegated task is still running. The `timeout: "45 minutes"` timer starts after the first turn launches and includes the wait for the result and any corrections.

Without `quiet`, the workflow asks for a missing result as soon as the turn ends. Without `returns`, the step ignores `quiet` and returns the agent's last message when the first turn completes. If the agent sends no text, T3 Code supplies `Child task completed without an assistant result.` on the workflow server or an empty string in a linked environment.

## CLI commands

```sh
t3 workflow start <name> --input '<json>' --key <key>
t3 workflow list [--status paused] [--tag <tag>] [--subject <url or id>]
t3 workflow show <run>
t3 workflow resume <run>
t3 workflow cancel <run> [--reason '<why>']
t3 workflow questions [--kind <kind>]
t3 workflow signal '{"choice":"yes"}' --run <run> --wait <name>
t3 workflow signal '<json>' --workflow <name> --channel <channel>
t3 workflow withdraw --run <run> --wait <name> [--reason '<why>']
t3 workflow hooks
t3 workflow store list
t3 workflow store set <key> '<json>'
```

- `--key` deduplicates starts across retries and version bumps.
- `signal` answers an open question or wakes a channel wait (signals sent before a channel wait are buffered for 7 days by default).
- `withdraw` cancels an open question so `ask` returns `None`.
- An agent can list and read runs from any thread, and start or signal them from one with Full access. Only you can answer or withdraw a question: an agent that tries is refused and told to ask you.
- `store` reads/writes shared state persisted between runs.

## Questions, tags, and subjects

- **Question kinds & tags**: Declare `asks: { kindKey: "Label" }` in workflow options and pass `kind` to `ask(...)` to filter open questions under **Needs you** (and `t3 workflow questions --kind <kind>`). Use `tags([...])` to label runs for filtering.
- **Rich choices & links**: Pass `links: [{ label, url }]` and choice objects `{ value, description, requireReason }` to require an explanation before answering. Answers record `answeredAt` and `answeredBy`.
- **Subjects**: Call `subject(issueOrPrOrThreadOrUrl)` (or pass `{ subject }` to `start(...)`) to display and link the target item in run lists, issue/PR views, and `t3 workflow list --subject <url>`. An issue or pull request view, and `--subject`, also show the runs that opened or touched that item, not only the run it is the subject of.

## Work on threads and check pages

A code step can act on a thread, or look at a web page, without an agent:

- `T3.checkpoints.diff(threadId)` reads what the thread's latest turn changed.
- `T3.threads.unsnooze(threadId)` wakes a snoozed thread.
- `T3.threads.fork(threadId)` forks a thread. The new thread stays quiet until something is sent there.
- `T3.threads.send(threadId, text)` sends a message to a thread.
- `T3.preview.verify({ url, expect: { text: "Welcome" } })` opens a page in the server's own browser, checks it and keeps a screenshot.

The steps themselves use no tokens. A message sent with `threads.send` does start a turn, and that turn uses tokens like any other.

If the server restarts during such a step, the step runs again but does not fork or send a second time.

`checkpoints.diff` answers `pending` for a short time after a turn ends, while T3 Code still keeps its files. Wait and ask again. It answers `none`, with the reason, when there will never be a diff, as in a folder without Git.

The page check runs on the server and is signed in nowhere. It can open anything the server can reach, your private network included. If an address comes from a webhook or an issue, check its host before you pass it to `preview.verify`.

## Concurrency limits

- **Whole-workflow cap**: Set `concurrency: 4` in workflow options.
- **Step pools**: Wrap a section in `within("builders", { limit: 4 }, ...)` (`limit: 1` acts as a lock). Waiting runs show as **Queued** in FIFO order; resumed runs re-acquire their pools first.
- Avoid nesting `within` on the same pool name (or a workflow's own concurrency pool), and avoid holding a lock across `invoke` if the child needs the same pool. Step names starting with `@pool:` are reserved.

## Triggers

- **Schedules**: `every` runs on an interval; `daily` runs at a local time of day (skipped if missed by >10 minutes while offline).
- **Webhooks**: Each request to a hook's URL starts a run. See [Webhooks](#webhooks).
- **Events in T3 Code**: `on` starts a run when an agent's turn ends, a turn's files are saved, a thread needs your input, a watched pull request wakes its agent, or another workflow's run ends. A run can also wait for one of these.
  - Events about one thread that arrive while a run is going start one run together after it.
  - An event never starts a workflow that helped cause it, and a chain of different workflows stops after four runs. Refused starts are in the run list under **Show … skipped**. A message you send yourself always counts as new.
  - This doesn't limit a workflow whose own step starts another one. If two workflows start each other that way, give them an end.
  - If workflows were off for more than about a day, the run list says which workflow missed events. A run that was waiting for one says it in that step.
- **Issues & PRs**: Triggers automatically on new issues or PRs via **Settings → Source control & issues** (polled ~every minute; only items opened after the workflow first loads).

### Webhooks

Run `t3 workflow hooks` to list each hook's path, and its public URL if this environment uses a [T3 Connect](./remote-access.md) tunnel. Anyone who has either one can start runs, so keep them as you would a password.

To accept only requests from the service you expect, have the trigger check its signature. This one is for GitHub:

```ts
webhook("push", {
  signature: {
    header: "x-hub-signature-256",
    encoding: "hex",
    prefix: "sha256=",
    secretName: "github",
  },
  maxAge: "1 hour",
});
```

- **Signing secret**: The file holds only the secret's name. Store the secret itself with `t3 workflow secret set github < secret.txt`; the server never shows it again. Until then the hook refuses every request, and you have to send those again from the service. `t3 workflow secret remove github` deletes it.
- **Held requests**: With **Settings → Sharing & access → Hold webhooks while offline** on, T3 Connect keeps requests for up to 24 hours while the environment is offline. `maxAge` refuses the ones that waited longer than that. A request sent straight to your server never waited, so `maxAge` does not apply to it.
- **Repeated requests**: A delivery the service sends again (same `X-GitHub-Delivery`, for example) stays one run. For a service without such a header, name the run from the request with `key`.
- **Limits**: A body can be up to 1 MiB, and a hook starts up to 60 runs a minute before it answers `429`. The same limit holds for a workflow that calls its own hook, so give such a loop an end.
- **Deliveries**: `t3 workflow deliveries` lists the latest requests to your hooks, what became of each, and the run it started. Add a delivery's id to see its headers and body. The list leaves out credentials in headers and the query, but keeps the body as it was sent.
- **Off**: While workflows are off, or a hook's file is not loaded, its URL answers `404` and nothing is listed. Managed policy can turn webhooks off for everyone.

## Follow runs, agent threads, and failures

Open **Open workflows** from the command palette (web/desktop). **Needs you** lists the questions waiting on you and moves to the next one once you answer; **All runs** lists recent runs, along with any older ones that still need you. Either way, pick a run to answer its question right there (press a number, then Enter), open its linked issue or pull request with L, read its steps and agent threads, or resume or cancel it. J and K move through the list.

- **Agent steps**: Each `agent` step runs in a regular thread (hidden from sidebar lists) that you can open live from the run. Supports custom `workspace`, `runtimeMode`, `interactionMode`, `title`, typed `returns`, and [linked environments](./remote-access.md#link-another-environment).
- **Retries & pausing**: Failed code steps auto-retry after 5, 20, and 80 minutes (or immediately on **Resume**). Failed or timed-out agent steps pause for manual resume (offline-start failures auto-retry). Cancelling stops active agent turns and child runs permanently.
- **Skipped runs**: Up to 500 skipped top-level runs are kept per workflow (configurable via **Settings → Labs → Skipped runs kept** or `"workflowSkippedRunsKept"` in `settings.json`).
- **Always-on requirement**: Runs only advance while the server that started them is online.
