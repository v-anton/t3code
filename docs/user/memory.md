# Universal memory

Universal memory (Labs) lets every agent you use share what it learns about you and your projects. Tell Claude that you prefer small commits, and Codex knows it in your next thread.

Memories stay on the machine that runs your agents. Checkouts of the same repository on that machine share them.

## Turn on memory

1. Open **Settings → Labs** and choose the environment.
2. Turn on **Universal memory**.

To choose differently for one project, select that project in Settings first, then set **Universal memory**. See [Settings and project overrides](./project-settings.md).

Agents can save a memory while they work, so you can ask one to remember something. **Auto-capture from finished threads** is also on once you turn on memory. It makes a background call to your [text generation model](./text-generation.md) after a thread finishes, and **Daily auto-capture limit** caps those calls. Turn it off if you want only the memories that you or your agents save on purpose.

T3 Code refuses to save a memory that looks like it holds a password or key.

## Review, edit, and forget

Open **Settings → Memory** to see what agents remember.

- **Review**: Memories saved by agents count as new until you mark them reviewed. Agents use them right away.
- **Pin**: Agents get a pinned memory at the start of every thread it applies to. They look up other memories when they need them.
- **Edit**: Correct a memory, or change whether it applies to one project, one folder, or every project.
- **Forget**: Agents stop using the memory at once. T3 Code deletes it for good after 30 days.

An edit reaches new threads first. A thread that is already running can keep the version it started with.

When you rewind a thread, T3 Code also undoes the memories that the removed turns saved.

## Pause memory for a thread

Choose **Pause memory for this thread** in the thread's menu, or in the command palette on mobile. The agent stops reading and saving memories there, and auto-capture skips the thread. Choose **Resume memory for this thread** to undo it.

T3 Code does not hand memories to a thread you share through a [guest link](./guest-links.md) or to a [subagent](./subagents.md) it starts, and auto-capture skips both. Their agents can still look memories up. Pause memory for a thread before you share it if your guest should not see what agents remember.

## Agents' own memory

Claude and Copilot also keep a memory of their own. Choose what happens to it under **Settings → Labs → Agents' own memory**, for all agents or for one:

- **Bridge to T3 Code** (default): What Copilot learns is saved in T3 Code instead. Claude keeps its own memory as well.
- **Keep separate**: Both agents keep their own memory, and T3 Code leaves it alone.
- **Turn off**: Both agents use only the memory in T3 Code.

To bring over what Claude or Codex already knows, use **Import from Claude** or **Import from Codex** in the Memory Manager. The agent's own files stay as they are.

## Use the command line

Run `t3 memory` on the machine that holds the memories. Add `--json` to any command for scripts.

```bash
t3 memory search "commit style"
t3 memory list --pinned
t3 memory get <id>
t3 memory save --kind preference --title "Small commits" \
  --summary "Keep each commit to one change" --body "Split unrelated changes into separate commits."
t3 memory forget <id>
t3 memory export --out memories.md
t3 memory import --from claude
```

`save` and `import` apply to every project unless you pass `--scope-key` with a key that `t3 memory list` shows, such as `github.com/owner/repo`. Claude keeps one memory folder per repository, so run its import from the root of yours.
