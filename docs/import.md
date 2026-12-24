# Import in detail

The README has the steps. This page lists what each source brings in and how duplicates, pauses and failures are handled.

## Sources

| Source | Where it reads |
| --- | --- |
| Claude Code | `~/.claude/projects` |
| Claude Code memories | `~/.claude/projects/*/memory/` |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` |
| Pi / OMP | `~/.pi/agent/sessions`, `~/.omp/agent/sessions`, and each OMP profile's `~/.omp/profiles/<name>/agent/sessions` (both write the same session format) |
| ChatGPT export | A ZIP, folder, or `conversations.json`. A ZIP is read with `unzip` on macOS/Linux and the built-in `tar.exe` on Windows; nothing is extracted to disk. |

Scanning is local and makes no model calls.

## Selecting

For Claude Code, its memories, Codex, and Pi / OMP, pick projects (busiest first), optionally filter by start date, then take all conversations or pick some.

| Key | Action |
| --- | --- |
| **Tab** (and **Space** when the filter is empty) | Toggle |
| **Enter** | Continue |
| Typing | Filter |
| **Ctrl+A** / **Ctrl+D** | Select / clear matches |
| **Esc** | Cancel |

Nothing is classified as work or personal for you.

## Cost

The preview shows rough source tokens (each message counted up to the 100,000 characters a summarizer is sent) along with the counts of new summary nodes (`summaries`), unbuilt leaves over 512 bytes (`longLeaves`), and the unbuilt internal merges that call the compactor (`merges`): a pair whose two lines joined stay within 512 bytes is kept as it is, for free, so short messages share calls. The preview takes a compactor's line to be 512 bytes, about what it writes, and the existing tree's lines at their saved sizes. Each compactor call also sends the memory view as (mostly cached) context, so actual spend depends on caching and model pricing; retries add variance.

## What gets imported

User messages and final assistant replies, word for word, with their original dates, as in Victor's recipe. Each newly imported conversation gets one note ahead of its new messages, naming its source, title, project and days; a conversation with nothing new gets none, and a memory file is already a note. The model sees an imported message as `[IMP 2026-04-08] user: …` or `[IMP 2026-04-08] talk (claude): …`, rendered from its origin and date rather than stored in its text. Short messages keep their own labels. When a summary is written, OptChat adds the day or range (e.g. `[IMP 2026-04-08..2026-04-11]`) from the imported messages it covers, within the summary budget. `[+ live]` means that summary also includes messages from this chat; those dates don't enter the range.

Older imports stored a `[Historical …]` header line in each message's text. Loading a profile drops it, so zoom, search and new summaries see the `[IMP <day>]` form; summaries already built keep their wording. The next import of any kind writes those messages into the new memory without their header, a quiet one-off migration. A paused import started before upgrading won't resume (its staged messages still have the header): discard it and start it again.

Left out:

- Tool calls and results, intermediate commentary, reasoning, subagent transcripts, replayed context, and image/audio/file bytes. Imported conversations keep a text placeholder for images.
- The output Claude Code logs for slash and shell commands. The command itself stays as typed (`/name args` or `!command`), except for a bare `/compact`.
- Claude Code's `[Request interrupted by user]` markers and the replies they cut off. A message typed to Claude Code while it was working counts as a user message.
- The context messages Codex injects, such as the AGENTS.md instructions and the environment context.
- The messages OMP injects (reminders, background job notices).
- For Pi / OMP, the skill's text and command output: `/skill:name args`, `!command` and `$code` stay as typed. `!!` and `$$` commands, kept from the model, stay out.
- Pi sessions that ran under OptChat: their messages are already in a profile's memory.

Also:

- Claude Code task reports and messages from other agents are marked as `work`, not your words.
- For T3 Code conversations recorded by Claude Code or Codex, imports keep your questions, quotes and comments without replaying handoffs, automatic continuations or context dumps. Explicit agent messages, delegated results and scheduled prompts count as `work`. Prompts from the CLI stay as user messages. Repetition alone never marks a prompt as scheduled.
- Dropped text never becomes a conversation's title.
- ChatGPT alternate branches are labelled as alternatives, and so are Pi / OMP branches left by a rewind (`[alternate branch]`).
- A forked session adds only its new messages.

## Claude Code memories

The auto-memory topic files in `~/.claude/projects/*/memory/` (not `MEMORY.md`, which only indexes them), picked by project. Each file becomes one dated note in the memory tree, not part of the prompt. An edited file comes in again as a newer note. Its date is the later of `modified` in the frontmatter and the file’s modification time.

## Duplicates

Re-importing skips messages already present, even if titles or paths changed. Claude Code resumes and forks (including T3 side chats) copy earlier messages. Imports match the original message ID, block index and text, even if a fork assigns new IDs. Importing a fork alone keeps its history. Re-importing does not relabel or remove messages already in memory. Changed source messages can appear as a separate historical version.

## Pausing

**Pause import** (or Escape) saves progress, and so does restarting Pi. `/optchat import` then offers **Resume** or **Discard staged import**. While an import is pending, chat in that profile is blocked; other profiles still work. Imports need the main agent and its subagents to be idle.

## From another app

An app such as optchat-app imports through `pi-optchat/files` ([storage.md](storage.md#reading-profiles-from-another-app)). It scans and previews in its own process, with no Pi and no model calls, and may take conversations from several sources in one run: they land in date order, one conversation after another, as a single source's do. The Pi that owns the profile does the import itself, since it has the compactor: it reads local conversations again and takes pre-parsed entries for sources on other machines, skips duplicates across the whole selection and refuses when nothing is new, with the same rules as `/optchat import` (main agent and subagents idle, no pending reports). The app pauses, resumes and discards it there too, and reads its state from `imports/status.json` through `readImport`, also after either of them restarts. As in the terminal, the owner starts a new session when an import ends, pauses or fails, so its profile opens again on the memory it now has.

## Safety

- Imports build a new memory generation and switch to it only when the whole tree is ready. The previous generation stays on disk.
- Source files are never modified.
- Damaged or unsupported records are listed before you start, so you can cancel or continue without them.
- Conversations that disappear during the scan are skipped with a warning.

See OpenAI's guides on [exporting ChatGPT data](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data) and the [conversation file format](https://help.openai.com/en/articles/9106926-transfer-exported-conversations-between-chatgpt-accounts).
