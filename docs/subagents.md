# Subagents in detail

The README covers the basics. This page has the rest.

## What a child gets

- The profile's memory view, its instructions, read-only `zoom`/`date`, and normal coding tools plus your installed extensions (except pi-optchat itself).
- The Pi built-in extensions the main session loaded: MCP, codemode and tool search.

The view stays the same between requests so the model can reuse its prompt cache. If more than an hour has passed since the child's last successful response (or launch if it hasn't replied yet), the next request refreshes the view without changing the task or transcript.

### Desktop tasks

With [Computer use](../README.md#computer-use) enabled and Cua Driver ready, Main, connected windows and subagents that can still delegate can use `computer` for one desktop task. It takes the same task fields as `spawn`, including `cwd`. The child has its usual tools, project instructions and extensions plus desktop and browser control. It can't delegate, be adopted, or list peers. Its parent can steer it with `tell` and read its transcript with `zoom`. A connected window that ends passes its live desktop task to Main.

### MCP servers

Your MCP servers (`~/.pi/agent/mcp.json`, the project's `.pi/mcp.json`) work in subagents, with the sign-ins you made in Pi.

- If MCP is off in the main session (`--no-mcp`, `-builtin:mcp` in settings, or an extension that replaces `/mcp`), it is off in subagents too.
- Each subagent opens its own server connections (stdio servers start once per subagent) and closes them when it ends.

## Titles

A spawn task may carry a `title`, a short label the agent writes for you. The Agents page, the agent view, the agent picker of a second terminal and an attached window's tab show it instead of the task's first line, and the child's reports start `[id · title]`. A task without one shows its first line, as before. The title is saved with the run, so it survives `/reload`.

## Model and thinking level

Each task runs the profile's subagent model (`/optchat agents model`), unless the spawn sets that task's `model` (`provider/id`, as in `/model`) or `thinking`. The agent sets them only when you ask for them.

- What a task leaves out comes from the profile: a model alone runs at the profile's thinking level, or the nearest level that model takes.
- The agent's instructions name the profile's subagent model and level, so it leaves a task's `model` unset unless you ask for another one. The `models` tool (`provider` optional) lists what a task may name, with the default marked; the agent is told to take ids only from it, never from memory, since the newest ids may postdate its training ("Opus" without a version means the newest).
- A model Pi doesn't know refuses the whole spawn before any child starts, and the error lists the models you can use.
- A resumed child keeps the model and level it ran with.

## Reports

Each child reports to its parent as soon as it finishes, as one message starting `[id]` (`[id · title]` with a title). The parent stays alive to receive reports; it never polls.

- A failed child reports its error text.
- A child whose request aborts with no stop (a provider abort) still reports `Task aborted: ...`.
- A stopped child's report says who stopped it (you, its parent, or Pi closing while it was paused) and that `tell` resumes it, followed by its last message when it has one.

### Grouped reports

Turn **Group subagent reports** on to have the children of one spawn report together: when the last of them finishes, their reports reach the parent as one message, `[id] report` each, in spawn order.

- Each finished report is journaled right away, so if Pi dies before the rest finish, the reports it already has are delivered at the next start.
- Messages sent with `tell_parent`, connected windows and their handoffs are never held back.
- A child resumed with `tell` reports on its own.

### How reports look

In the main chat, subagent messages and reports appear in a dark grey box labelled `↳ subagent <id> · still running` or `· report`, so they don't look like something you typed.

- The model still receives them as ordinary user messages.
- Memory logs them as kind `work` (older logs hold them as `user` messages starting `[id]`).
- Exception: reports recovered at startup, before your first message in the session, still show as plain user messages.

### Reading a child's chat

Every report ends with `Full chat: zoom("<id>")`, so the agent can check it against what the child actually did. The report box leaves this trailer out.

`zoom` with a run ID returns that child's chat so far as `kind|text` lines: its task without the memory view, replies, tool calls, tool results cut to their first and last ~500 characters, and what it was told. It comes in 25,000-character pages that say which `offset` to go on from. It works on running children too. A subagent can read its descendants' and siblings' chats, but not a sibling's children.

### Hand work to a new parent

`spawn({ tasks: [{ task: "Once both reviews finish, address the findings and run the tests." }], adopt: ["aabbccdd", "11223344"] })` starts one coordinator. It receives the workers' IDs and states before its first turn. It can `tell` them, gets their `tell_parent` messages and reports, and waits for them automatically. The old parent stops waiting for them. Messages already sent stay where they went.

- Pick distinct subagents in your own subtree, not connected windows. Each moves with its descendants, so only list the roots. The new tree must fit **Subagent levels** (at least 2), and the coordinator uses an active slot.
- A result already sent to the old parent is copied into the coordinator's prompt; that finished run keeps its original parent. A worker that finishes during launch reports directly to the coordinator. If launch fails, the old parent keeps the workers.
- With **Group subagent reports** on, workers still running form a new group in the order listed. The old group delivers as soon as its remaining members are done. Paused workers wait for guidance and report separately after resuming.
- Ownership survives a restart. As for other nested runs, groups do not: the resumed parent is told which children were cut off and can resume them with `tell`.

Main can also hand work to an **open connected window**: `tell({ id: "<window id>", message: "Please coordinate these reviews.", adopt: ["aabbccdd", "11223344"] })`. This uses no extra slot or level. The window gets the message, takes over the selected subtrees, and can resume finished agents with `tell`. Unfinished work returns to Main when the window ends. Pick agents on one machine per call: a Home window can manage local or remote work, while a remote window can only take work on its own machine.

### Siblings

Subagents started together see each other's IDs and short task labels just after the shared memory view. `peers()` lists active siblings (including paused ones) across spawns, with their state and working directory. A sibling is another subagent of the same parent run, or another direct child of the main agent. Connected windows aren't siblings.

This is read-only: a sibling can use `zoom` with a known ID even after the other finishes, but siblings cannot guide or resume each other with `tell`.

## The "agents at work" status line

While any subagent runs or a connected conversation is open, each new input to the main agent (your message, a report, a `tell_parent` message, the restart note, a connected window's message) ends with one status line:

```
[OptChat status] Agents at work now: 8f28e694 "Review PR #123 carefully". Open connected windows: c4e1131c "Live todo list".
```

It lists IDs and short previews of titles or opening tasks. Connected windows appear separately, even when idle. Empty tabs have no conversation yet. A remote window appears only while its worker reports it open over a live link.

- It is rebuilt each time and never stored.
- It isn't repeated on the calls after a tool result within one turn, and nothing is sent when both lists are empty.
- The main prompt says what the label means, so the model doesn't take it for the user.
- It comes after the cached view and turn, with the turn's cache mark on the block before it, so it costs no cache.

## Talking to a running child

- The parent sends a running child guidance with `tell`.
- The child messages its parent mid-run with `tell_parent` (a question, an early finding). It reaches the parent like a report, marked "still running": between tool calls if the parent is busy, or waking it if it's waiting.

## Resuming a finished child

`tell` to a finished child resumes it: the same agent (ID, parent, model, directory) reopens its saved transcript, gets the message as a new prompt, and sends a new report.

- This also works for children from earlier Pi sessions.
- Only the agent that started the child can resume it, and the resumed child takes one active slot.
- Connected windows can't be resumed, and a child whose transcript is missing must be spawned fresh.

## Levels and limits

- **Subagent levels** defaults to 3: child, grandchild, great-grandchild. Subagents started by the main chat or a connected window are level 1. Set the limit to 1 in `/optchat settings` to disable nesting.
- **Max active agents** (8 by default) caps how many agents can be active per profile, including parents waiting on descendants.
- Going over a limit returns an error; there is no queue.

## Stopping and restarts

- Stopping an agent stops its whole subtree. A failed parent stops its descendants.
- Local agents run inside the Pi process. Closing Pi stops them.
- Subagents that were working when Pi closed, crashed or `/reload`ed are resumed from their saved transcripts when the profile next opens in interactive Pi, and the main agent is told which.
- Headless `pi -p` doesn't resume them; they wait for the next interactive start.
- `--mode rpc` doesn't resume them by itself either: its host asks its user, then resumes them with `resumeCutOff` from `pi-optchat/files`.
- Ones you stopped or paused aren't resumed. Desktop tasks also require an explicit resume; Pi never restarts them on its own.

## Long subagent turns

Subagent transcripts aren't in the summary tree, so subagents use Pi's own compaction instead of the Turn refresh threshold, starting at about the same point.

## Remote machines

When a [machine bridge](remote-agents.md) attaches machines to the profile, Main and connected windows on Home see their names and a `machine` parameter on `spawn`. Both appear or disappear on the next turn, without restarting Pi. The choice applies to the entire batch. An unknown machine or unsupported window owner errors rather than starting the work locally. Set `cwd` for the **remote** filesystem; the worker's launch directory is the default.

With Computer use enabled, Main and connected windows on Home can also pass `machine` to `computer` when the bridge advertises ready desktops. Subagents use only their own machine’s desktop. This works even without a local driver. On a worker, agents and connected windows can use only that machine’s desktop. Losing the link stops its desktop tasks, including paused ones; reconnecting does not replay the request.

Other remote subagents keep working when Home goes offline and report back on reconnect. With nesting enabled, a remote subagent can receive reports and start follow-up work on the same machine without waiting for Home.

Each worker enforces the profile's agent limit independently, including its nested subagents. Descendants stay on that machine; `peers` and `adopt` don't cross machines. For remote adoption specify the same machine as the agents being adopted. Home can `tell`, stop, delete and read pages of their chats over the link. Active remote work blocks importing into the profile, not closing Home.
