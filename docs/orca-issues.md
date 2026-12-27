# Drafts of issues for stablyai/orca

Published 2026-11-11 (by the user's decision): 1 as a comment on stablyai/orca#19826 ("Let plugin panels render in the workspace area", which it overlaps): https://github.com/stablyai/orca/issues/19826#issuecomment-6780278191; 2 as stablyai/orca#40879; a third, on a terminal's busy state and unsaved editor tabs (backlog item 15), as stablyai/orca#40880. Earlier: stablyai/orca#40813 (moving focus between the plugin's tab and panel).

Published 2026-11-16 (by the user's decision): stablyai/orca#43189, plugin workers get no session environment (`XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, `SSH_AUTH_SOCK`), so git credential helpers on the session bus fail. Fixed in Orca 1.4.262 by stablyai/orca#43284 (merged 2026-11-16): workers keep `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` and `SSH_AUTH_SOCK` of Orca's launch environment. The plugin's workaround (`sessionRuntimeDir` in `src/worker/launch.ts` and its test) was removed on 2026-12-10, and `engines.orca` raised to `>=1.4.262`.

Published 2026-11-17 (by the user's decision, after checking that both behaviors are deliberate in Orca's code and asking for a change that keeps their reason):
- stablyai/orca#43532: Orca's `orca-plugin-frame` handler answers 503 past 32 requests in flight (`PLUGIN_FRAME_MAX_IN_FLIGHT`, `plugin-frame-protocol.ts`, kept to bound memory and open streams), and a module fetch that gets a 503 fails the frame's whole module graph. The Diff tab then stayed blank about 1 time in 15-20 it was shown (caught with a load trace on 2026-11-17). The plugin loads its highlight.js grammars with `import()` for the file shown (`src/ui/highlight.ts`), so its widest import level is 8. Nothing to remove when Orca fixes it: the lazy grammars also halve what each tab loads.
- stablyai/orca#43533: a development folder plugin reloads on every change in the folder except `.git`, `.orca` and `node_modules`, so agents' git worktrees under `.claude/worktrees/` reload it (worker, panel and tab start again). Locally the plugin is loaded from a checkout nobody edits (see README "Development").

## 1. Plugin API: open a plugin's own view in an editor tab without a file

**Problem.** A plugin can contribute a panel (sidebar) and a custom editor (a tab for a file type), but it cannot open a tab of its own. The only way to get a full-size view next to the other editor tabs is `editor.open` on a file that matches the custom editor's `extensions`.

**What the Git Log plugin has to do today.** It writes an anchor file (`.orca-git-log.gitdiff`) into the root of the user's workspace, opens it with `editor.open`, and adds the file name to `.git/info/exclude` so it does not show up as untracked. This works, but:

- the plugin writes into the user's working directory and into `.git/info` only to get a tab;
- the file is visible in the file tree and in file search, and a stale anchor stays behind if the plugin is removed;
- every plugin with a tab-sized view would have to repeat the same workaround.

**Proposal.** An API such as `orca.editor.openView({ editor: 'diff-tab', title, state })` (or a `contributes.tabs` entry plus `orca.tabs.open(id, params)`) that opens a custom editor tab that is not backed by a file. The tab would carry a title and an opaque JSON `state` that the frame can read, and would be restored after a restart like other tabs.

**Alternatives considered.** A virtual document URI scheme for custom editors (`plugin://<key>/<id>`) would also do.

## 2. Pass the active theme's syntax token colors to plugin frames

**Problem.** Orca themes define syntax colors (`tokenColors`), but a plugin frame only receives the UI variables (`--orca-*`) and the `light`/`dark` class. A plugin that shows code (a diff viewer, a blame view, a snippet panel) cannot color it like Orca's own editor and Orca's themes cannot restyle it.

**What the Git Log plugin has to do today.** It ships its own light and dark palettes in the style of WebStorm. The result does not follow the user's theme: a custom or third-party theme changes the whole UI except the code. Reading the theme file from disk is not an option for a plugin: it is Orca's internal state and not part of the plugin API.

**Proposal.** Give frames the token colors of the active theme, either as CSS variables set next to the `--orca-*` ones, for example `--orca-syntax-comment`, `--orca-syntax-keyword`, `--orca-syntax-string`, `--orca-syntax-number`, `--orca-syntax-function`, `--orca-syntax-type`, `--orca-syntax-variable`, `--orca-syntax-constant`, `--orca-syntax-operator`, `--orca-syntax-tag`, `--orca-syntax-attribute`, or as a `tokenColors` field in `FrameTheme` (scope list with foreground and font style) for plugins that map TextMate scopes themselves. The variables are simpler and cover most plugins; the field is more complete.

## 3. Plugin API: launch an agent the way the new-agent menu does, and send text to an open chat

Draft, 2026-11-15, not published (the user's decision: write it down, publish later). Checked against Orca 1.4.258's bundle; no duplicate found by `gh search issues` for agent launch, chat send or the agent list in plugins. Related: #34029, #40320 and #37701 (launching as a chat elsewhere), #36236 (a model per launch).

**Problem.** A plugin that hands work to an agent cannot do what Orca's own "send notes" menu does. In the plugin host API:

- `agent.launch` takes `{ workspaceId, agent, prompt }` and always starts the agent's CLI in a terminal. It cannot start it as a chat, and cannot pick a model or a reasoning effort. The `orca agent launch` CLI can (`--surface chat|terminal`, `--model`, `--effort`), and so can the new-agent menu.
- There is no way to list the agents the user can launch (detected, enabled, the default one, which surfaces each supports). `agents.list` returns only running agents.
- A plugin cannot send text to an open chat. `terminal.sendText` reaches only terminals of the active worktree, and a chat has no terminal id (`agents.list` would give `terminalId: null`). Orca's notes menu delivers to chats with `agentSession.send`.

**What the Git Log plugin needs it for.** It will let the user leave review notes on a commit selection in its Diff tab and send them to an agent, the way Orca's diff notes do. Today it can offer only terminal agents of the active worktree and a new terminal agent, with Orca's defaults; the user's chats and the model they want for a review are out of reach.

**Proposal.**

1. `agent.launch` accepts `surface?: 'chat' | 'terminal'` (default: the user's Chat | CLI setting for that agent), `model?` and `effort?`, as `orca agent launch` does.
2. A host method such as `agents.available` that returns what the new-agent menu shows: each agent's id, name, whether it is enabled and detected on the workspace host, its surfaces, and which one is the default.
3. `agents.list` includes chat sessions with a `sessionId`, and a method such as `agent.send({ terminalId } | { sessionId }, text)` that delivers text the way the notes menu does (waits until the agent is idle). It could sit under a capability like `agent:send`.

**Alternatives considered.** A plugin's trusted worker can run the `orca agent launch` CLI itself, but that goes around the plugin API and its capabilities, and has no way to reach an existing chat.

Update 2026-12-10: the CLI can reach a chat now (`orca agent send <orca_session_id>`, Orca 1.4.304), and Orca documents that a worker keeps `ORCA_USER_DATA_PATH` so its `orca` CLI reaches the running app. The plugin sends review notes to the chats of the workspace that way (the user's decision, 2026-12-10), marked `shortcut:` in `src/worker/orcaCli.ts`; item 3 of the proposal, or stablyai/orca#43729 / #47854, would replace it. The worker finds the CLI through the plugin's Orca CLI setting, else `ORCA_CLI_COMMAND` (stablyai/orca#55770, open), else by name in `PATH`; with an AppImage-based Orca on Linux the name finds Orca itself, because `AppRun` puts the app's folder first on `PATH` (commented on stablyai/orca#55758 by the user's decision, 2026-12-10: https://github.com/stablyai/orca/issues/55758#issuecomment-7599993915). When #55770 ships, the setting is needed only where `ORCA_CLI_COMMAND` is missing.

## 4. Plugin API: a custom editor names its tab

Published 2026-12-28: [#87518](https://github.com/stablyai/orca/issues/87518). The change for Orca is sent, 2026-12-28: [#87565](https://github.com/stablyai/orca/pull/87565), branch `feat/plugin-editor-tab-title` of `predmaxim/orca` (clone in `~/Projects/orca`), text in [orca-pr-tab-title.md](orca-pr-tab-title.md). Checked against v1.4.324 and `main`: a tab in `edit` mode is labelled with its file's name (`editor-labels.ts`), `editor.open` takes `{ workspaceId, path }` only, and the frame's types have no title. No duplicate found by the GitHub search API ("plugin editor title", "custom editor tab title", "plugin tab name"). Related: #19826 and its PR #57712 (a plugin panel as a tab, with the manifest's fixed title), #64583 (Orca's own diff tab with a plugin's content and a `title`), #57620 (a title for a terminal pane), #84511 (`editor.open` picks one of the plugin's editors).

Title: `[Feature]: Plugin API: let a custom editor set the title of its tab`

**Problem or use case**

A custom editor's tab is always labelled with the name of its file. That is right for an editor of that file, and wrong for one that shows something else.

My plugin ([predmaxim/orca-git](https://github.com/predmaxim/orca-git)) shows diffs in one tab per repository. A plugin cannot open a tab without a file, so the tab is a custom editor on an anchor file, `.orca-git-log.gitdiff`, and it steps through the changed files with ← / →. Whatever file it shows, the tab says `.orca-git-log.gitdiff`. With several workspaces and split groups there is no telling these tabs apart, or seeing which file one of them is on, without opening it. Orca's own diff tabs say `upload.ts (diff)`.

A viewer that shows one part of its document at a time (a notebook page, a sheet of a workbook, a query and its result) has the same need.

**Proposed solution**

One method next to `setViewState` on the frame's document API:

```ts
/** Names this tab, for an editor that shows something other than its file; null goes back to the file's name. */
orca.document.setTitle(title: string | null): void
```

- Plain text on one line, cut at a length such as 120 characters; no icon, no markup.
- It applies while the plugin's editor is the tab's view. The source view, a disabled plugin or a closed tab goes back to the file's name.
- Orca keeps the last title with the tab, as it keeps the view state: the frame is unloaded in a background tab, which is when the label matters most.
- The file stays visible where it identifies the document: the tab's hover card, the path in the editor's header, the unsaved-changes dialog. So a plugin cannot pass its tab off as another file, and its own icon stays on the tab.
- No new capability: the frame only names its own tab.

I would be glad to send the PR.

**Alternatives or additional context**

- A `title` in `editor.open` would name the tab when it opens, but not when the editor moves to another file inside it.
- One anchor file per shown file gives right names today, but leaves a tab for each file looked at, and a wrong name after the first step inside a tab.
- Renaming the anchor file on disk does not help: Orca marks the open tab as renamed and keeps its label.
