# Needs you

**Needs you** lists everything that waits for you, across your threads, subagents, workflows, and connected machines. Answer a request there and the next one opens, so you can clear the list without going from thread to thread.

## Open the list

- **Web and desktop**: Select the inbox icon at the bottom of the sidebar. Its number is how much waits. To hide it, use **Settings → General → Navigation entries**.
- **Mobile**: Tap the row at the top of the thread list, such as **3 things need you**. It shows only while something waits.
- **Keyboard**: Press `mod+i`, also with a hardware keyboard on a phone or tablet. Or choose **Open what needs you** in the command palette. `mod` is `Cmd` on Apple devices and `Ctrl` elsewhere.

## What it shows

- **Approvals** for commands, file changes, and other actions.
- **Questions**, along with requests for a [secret](./secrets.md), requests to [link a machine](./remote-access.md#link-another-environment), and steps an agent waits for you to finish.
- **Workflows** that ask you something or have paused.
- **Guest messages** that wait for you to send or dismiss them.

Each group starts with what has waited longest. Threads that a tag or a filter hides from your sidebar are in the list too. A subagent's question stays out while its parent agent may still answer it.

Requests on a machine you are not connected to are last, under **Not connected**. They are not part of the number, and you can answer them once the machine is back.

## Answer a request

Select a request to read and answer it. Its title opens the thread or the workflow run.

- Buttons and answer keys rest for half a second when a request appears, so a second press cannot answer something you have not read.
- If a request ends before you answer, for example because you answered it on another device, it says **No longer waits** and shows what you had typed so you can copy it.
- A secret or a pairing code you typed is gone once you leave the page.

## Keys

| Key                  | What it does                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `J` / `K`, `↓` / `↑` | Move through the list                                                                          |
| `1`–`9`              | Pick an answer to a question                                                                   |
| `mod+Enter`          | Send the answer                                                                                |
| `A`                  | Approve once, resume a paused workflow, review a machine link, or send the first guest message |
| `D`                  | Decline, cancel a paused workflow, or dismiss the first guest message                          |
| `Enter`              | Open the thread or run, or go to the next request if this one is over                          |
| `Esc`                | Go back                                                                                        |

While you type, only `mod+Enter` and `Esc` work, and `Esc` leaves the text field. Approvals that last longer than one request, such as **Allow for this session**, have no key.

To change `mod+i`, remap **Needs You: Open** in **Settings → Keybindings** on web or desktop. The keys in the list are fixed.

## What it leaves out

- **Snoozed threads**, until they wake. A new approval or question [wakes them early](./thread-sidebar.md#snooze-options).
- **Archived threads**.
- **Proposed plans** that wait for your review. They stay in their thread.
