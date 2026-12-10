# Review notes to the agent of this session

Date: 2026-12-10. Status: draft for approval.

## Intent

The user sends review notes to the agent that wrote the code, because it remembers the context and can fix
what the notes point at. Today **To agent** offers only a new agent of a kind, or the one agent the plugin
itself started ("to the same agent"). The agent the user works with in the workspace is usually an Orca chat
(`orca agent list --worktree current --json` on 2026-12-10: one agent, `kind: "chat"`, `agent: "claude"`),
and the plugin cannot reach a chat at all.

## Goals, non-goals, anti-goals

- Goal: the **To agent** menu lists the main agents running in the focused workspace now, chats and terminal
  agents, and sends the notes to the one picked, in the same review folder form as today.
- Only main agents. A subagent is never a target. Orca already folds an agent's subagents into its row: one row
  per pane or chat (`plugin-workspace-projection.ts:171-200` and `combined-agent-status-entries.ts:47` in
  stablyai/orca at v1.4.304), and `orca agent list` showed only the main chat while a subagent of it ran
  (2026-12-10). Agents that orchestration dispatched (an `agents.list` row with a `task`) are left out too.
- Non-goals: agents of other workspaces; choosing a model; changing how a new agent starts.
- Anti-goal: a hardcoded path to Orca's CLI or its shim (`~/.config/orca/linux-orca-cli-shim`, the AppImage
  cache). The plugin finds the CLI the way the user's shell would, or says it cannot.

## Approaches

1. **The worker runs Orca's CLI** (chosen by the user, 2026-12-10). Chats are listed with
   `orca-ide agent list` and reached with `orca-ide agent send`; terminal agents keep the host API
   (`agents.list`, `terminal.sendText`). Orca documents that a worker keeps `ORCA_USER_DATA_PATH` "so the
   `orca` CLI reaches the running app" (`docs/reference/plugin-authoring.md:221-229`, upstream 18e66d8c2), and
   that the Linux command is `orca-ide` (`docs/site/content/docs/install.mdx`). Cost: this reach is not among
   the capabilities the user approves (a worker is not a sandbox, as the same page says).
2. Terminal agents only, through the host API. Clean, but the user's agent is a chat: it misses the goal.
3. Get a chat method into Orca's host API first (stablyai/orca#43729, #47854 are open), build after a release.
   Right in the long run; the date is not ours.

When Orca adds a host method that sends to a chat, the CLI path goes: the code carries
`shortcut: no host API sends to a chat (stablyai/orca#43729); use it when Orca adds one`.

## Design

**Finding the CLI.** `orca-ide` on Linux, `orca` elsewhere, looked up only in the absolute entries of the
worker's `PATH`, by the same rule as git in `src/worker/launch.ts` (never the repository, never a relative
entry). Orca puts its CLI on `PATH` when the user registers it (Settings → General → Orca CLI writes
`~/.local/bin/orca-ide`). Not found: the menu shows one disabled line saying so, with that hint.

**Listing.** When the menu opens, the worker answers with the session's agents:
- chats: `orca-ide agent list --worktree path:<workspace root> --json`, rows with `kind: "chat"`, newest first;
  each with its `orcaSessionId`, `agent` and `title`;
- terminal agents: `agents.list` rows with a `terminalId` and no `task`.
The CLI runs through `execFile` (no shell) with a timeout; a failure or a malformed answer lists no chats and
keeps the rest of the menu.

**Menu.** A group above the new-agent kinds, one line per agent: its kind, the start of its title, chat or
terminal. A chat is always offered: a busy chat queues the message behind its current turn
(`orca agent send --help`). A terminal agent is offered only when it is `done`, as today; otherwise its line is
disabled ("busy"). The existing "to the same agent" line stays as it is.

**Sending.** The same review folder, notes marking, rollback and messages as today (`sendNotes` in
`src/worker/main.ts`), with one more target:
- chat: `orca-ide agent send --id <orcaSessionId> --text <prompt> --json`; the id must look like a UUID;
  anything but an accepted answer undoes the send (notes back to unsent, folder removed) and shows the reason;
- terminal agent: `terminal.sendText` after the `done` check, as the same-agent path does now.
A send to a session agent does not change the stored "same agent" record. The prompt keeps today's limits
(one line, at most 4096 characters, no backtick); the shell-character rule applies only to text typed into a
terminal.

**Guide.** `SKILL.md` opens with "You are an independent reviewer", which is wrong for the author. It becomes
neutral for both: the user left notes on a diff; give an honest check, do not agree to be agreeable and do not
defend the code. The rest of the guide already holds for the author ("who wrote or changed the code does not
matter").

**Answers.** As today: `answers/<note id>.md`, read on `agent.status.changed` and whenever the notes are listed.

## Open for the builder

- Whether Orca fires `agent.status.changed` for chats. If it does not, answers show on the next notes refresh;
  say so in the README.
- Whether `orca-ide` is on the `PATH` Orca gives its workers on this machine: the first live check.
- Labels in `en` and `ru`, handler names, how tests stand in for the CLI (a script on a temporary `PATH`).
- README ("Send notes to an agent", Limitations) and `docs/orca-issues.md` §3 updated with the change.
