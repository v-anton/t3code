# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer (`mod+shift+a` or the model picker's **Permissions** menu).

Configure the default for new threads in **Settings → Threads → New threads → Permissions** (default: **Full access**; projects can override). Administrators can cap available modes with a [managed policy](./managed-policy.md#permission-modes).

| Mode                  | Behavior                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                          |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask.              |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones. |
| **Full access**       | Runs commands and edits without approval prompts.                                         |

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests appear in the parent conversation with the subagent's name so you can approve without switching threads.

## Remembering T3 Code tool approvals

When Codex asks to run a built-in T3 Code tool, such as starting a delegate, choose **Always allow in this project** to remember your approval for that tool and Codex instance. New threads in the same project use the saved approval.

Open **Settings → Tools → T3 Code tools** to revoke an approval. On mobile, open **Settings → Threads → T3 Code tools**. **Reset all** clears the approvals shown by your current filters.

## Git push hooks below Full access

When an agent below **Full access** opens a PR using T3 Code's built-in pull request tool and the push would execute local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`), T3 Code prompts you every time—naming the branch and hook files/commands—before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode prompts too.
- Providers that can't show this prompt push without running hooks and inform the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Limit an agent's T3 tools

T3 Code gives agents tools of its own, for example to start threads, use the browser and open pull requests. **T3 tools** sets which of them an agent may use.

This limits T3 Code's own tools only. The agent keeps its shell, its provider's tools and your other MCP servers, so an agent limited to **Reviewer** can still edit files or run `gh pr create` in its shell. Use a permission mode to control those. A limit does not change the permission mode, and it is not a sandbox.

| Limit           | T3 tools the agent can use                                                             |
| --------------- | -------------------------------------------------------------------------------------- |
| **Reviewer**    | Reads threads, pull requests, CI and issues. Changes nothing but its own thread.       |
| **Implementer** | Also starts and steers threads, and uses the browser and devices.                      |
| **Deployer**    | Also opens, reviews and merges pull requests, reruns CI, and creates and edits issues. |

- **One thread**: On web and desktop, choose **T3 tools** in the thread's menu or the command palette. On mobile, open the thread's settings from the model button.
- **Every thread of a provider**: Choose **T3 tools** in **Settings → Providers** under that provider.
- **Every agent on an environment**: An administrator can set a limit in a [managed policy](./managed-policy.md#t3-tools).

All the limits on a thread apply together, and each one must allow a tool. A change applies from the agent's next tool call, also in a turn that is already running. An agent that lists its tools once per session may not see tools that you give back until its session restarts. Threads that an agent starts keep its limits, on [linked machines](./remote-access.md#link-another-environment) too. T3 Code refuses to start one on a linked machine whose version cannot apply them. An agent can only narrow a limit. To widen one, change it yourself.

An agent under a limit that you or it set cannot schedule tasks, or change projects, MCP servers or environment settings, because those would keep working without the limit. It can always hand in a result that it was asked for.

### Choose single tools

A limit can also name tools or groups of tools, and it can keep T3 Code's tools to files in the thread's workspace. Tell an agent which limit a thread it starts should get, or set one for a provider in `settings.json`:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "capabilityProfile": {
        "preset": "reviewer",
        "allow": ["browser"],
        "deny": ["preview_evaluate"],
        "paths": "workspace"
      }
    }
  }
}
```

- `preset` is `reviewer`, `implementer` or `deployer`. Without it, `allow` lists the only tools the agent gets.
- `allow` and `deny` take tool names, or these groups: `attachments`, `browser`, `devices`, `environment`, `feedback`, `html`, `issues`, `messages`, `orchestration`, `pull-requests`, `theme`, `widgets` and `worktrees`. `deny` wins over `allow`.
- `"paths": "workspace"` keeps T3 Code's tools to the thread's worktree or project folder. Its HTML tools open no file outside it, and the browser uploads no files. The agent can start threads there or in a new worktree of the project. It can steer those and the other threads in its folder, but nothing in another project or on a linked machine. The rule does not limit the files an agent reads in other ways.

The menus show such a limit as **Custom**. If T3 Code cannot read a limit in `settings.json`, for example because a key is misspelt, it refuses that provider's agents every T3 tool until you fix it.

To find out what a limit allows, ask the agent to check a call with `t3_tool_check`. It says what T3 Code would decide and which limit decides it, without making the call.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, Grok Build, Antigravity (account-dependent; falls back to Supervised if unavailable), Muse Code, fx, and GitHub Copilot. Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). In **Full access**, Claude's own settings can still require approval or block dangerous removals. While an approval is pending, typing a reply declines it with feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network restrictions can still prompt unless commands were allowed for the session.
  Codex offers only the modes your organization's `requirements.toml` or device management allows. If it rules out `danger-full-access`, **Full access** is unavailable and a thread already set to it runs in **Supervised**; if it also rules out `read-only`, pick a mode Codex offers. This covers sandbox requirements only, not approval-policy requirements, and when Codex can't report its requirements every mode stays offered.
- **Grok Build**: Restricted modes enable the SDK sandbox where supported. See the [Windows permission limits](./providers-grok.md#capabilities-and-limits).
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14+ (otherwise falls back to Supervised).
- **Muse Code**: No **Auto-accept edits** (falls back to Supervised).
- **Kiro**: Only **Supervised** and **Full access** (other modes fall back to Supervised). In Supervised, Kiro also asks you to review turn file changes; see [Kiro](./providers-kiro.md#permission-modes).
- **Antigravity**: May still send native approval prompts in **Full access**.
- **GitHub Copilot**: In every mode, reads workspace files and runs commands it considers read-only without asking; see [GitHub Copilot](./providers-copilot.md#permission-modes).
- **ACP Registry agents**: T3 Code answers their approval requests according to the selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

See the [provider guides](./install.md#providers) for provider-specific setup and limits.
