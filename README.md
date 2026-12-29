# Git for Orca

![Git sidebar with six selected commits and their files on the right, the Diff tab with one of the files on the left](images/git-dark.png)

## About this fork

This is a fork of [emamalet/Orca-git-log-panel](https://github.com/emamalet/Orca-git-log-panel) that reshapes the interface after the WebStorm Git tool window: a sidebar with a branches tree, the commit list and the files of a multi-commit selection, and a Diff tab for the file you click. The Git engine (`src/worker`) is kept as close to upstream as possible. The design is in [docs/superpowers](docs/superpowers) and the engine review in [docs/engine-review.md](docs/engine-review.md).

To pull in upstream changes:

```sh
git fetch upstream && git log --oneline main..upstream/main
```

Then bring over what you need with `git cherry-pick` or `git merge upstream/main`. Pull requests are not sent to upstream.
Upstream up to ca9c02c (0.3.1) was reviewed on 2026-12-11: Ctrl+click on a branch and the upstream label kept to the
tooltip were taken over (by hand: the code has diverged); the rest is covered here or not taken (WSL workspaces, which
trust every repository with `safe.directory=*`; the panel icon; a locate button).

An [Orca](https://www.onorca.dev) plugin that adds a WebStorm-style **Git** view to Orca: a branch tree, a
colored commit graph, the files changed by a whole multi-commit selection, a syntax-highlighted diff in an
editor tab, review notes that go to an agent and come back answered, a form to commit the uncommitted files, and a
right-click menu to rewrite history. The interface follows Orca's language (English and Russian).

![Review of a branch: its files with their notes in the sidebar, a note with the agent's answer in the Diff tab](images/review-dark.png)

![Changes section: ticked files in their folders, a commit title and description, and a note on the working copy](images/changes-dark.png)

![Diff tab: a side-by-side diff of a TypeScript file, its halves joined by bands: green for an added line, blue for changed ones](images/diff-dark.png)

![Branch tree grouped into folders](images/branches-dark.png)

## Features

- **Sections**: Branches, Changes, Commits, Files and Details stack in a column, like the WebStorm Git tool window. Click
  a header to collapse a section to one line with its summary (number of selected commits or files); all of them
  can be collapsed, and the collapsed ones under an open section stand at the bottom of the column;
  drag the edge between open sections to resize them (a line shows under the pointer). The layout is
  remembered.
- **Changes**: the files changed since the last commit, one row each: a checkbox, the status letter (`?` for a new file), the name
  and its folder; conflicts first, new files last. The checkbox says what is in the index: a tick, all changes of the file; a dash,
  a part of them (staged in a terminal, or the file was edited after it was ticked); empty, nothing. A click on it puts all of the
  file in, or takes it out; the file itself is never touched. **All files** does it for the whole list. The button at the right of the
  header shows the files in their folders, or in one list again: a folder has a checkbox for all of its files, and the panel remembers
  the choice and the folders you folded. A click on a row (Enter)
  opens the file in the Diff tab: all its changes, the last commit against the working copy, with the other files one arrow away;
  Space ticks the row under the cursor. Review notes work there as in a review, with the review off too (see Review notes); a row counts the threads not resolved in its file. A file with a merge conflict has no
  checkbox: resolve it and `git add` it. A repository inside this one (an agent's worktree, say) is not listed.
  Under the list, a title, a description and **Commit** (`Ctrl+Enter` in either field) commit what is in the index, with git's hooks and signing; a file
  with a dash goes with its staged part only. The text is kept until the commit succeeds. A refusal (a hook, a missing name or email)
  shows git's own words under the text. When someone else (an agent of the same worktree, a terminal) changes the index while you write, a line names the files, and Commit
  asks once more; when the index moved in the very moment of the click, nothing is committed. A file that a hook or another program
  stages while the hooks run goes into the commit all the same, as git reads the index again after them: the banner then names it, and Undo Commit takes the commit back. A commit ends a stopped merge,
  cherry-pick or revert; during a rebase it is refused. The list is read when the panel gets the focus, on Refresh, when the index changes and
  when an agent stops: an edit saved outside of git in between shows at the next of these. At most 2,000 rows show; **All files** takes the rest too.
- **Push** next to Fetch (`Shift+K`): a dialog lists the commits that go and where (the branch's push
  target, as a plain `git push` would pick it); it sends exactly the commit the dialog listed. A branch
  git would push nowhere (no upstream, or under `push.default=simple` an upstream of another name, like a
  branch made from `origin/main`) is published: pick the remote and the name on it (its own name by
  default, never `main` by accident), and the upstream is set. When the remote has commits the branch lacks, the banner
  offers a force push with lease: its confirmation lists the commits the remote would lose, offers a
  backup of the remote's tip, and the push is refused if the remote changed since the last fetch.
- **Current branch** at the top left, next to Refresh, Fetch and Push: the branch (or the commit of a detached
  HEAD), the commits to pull (↙, blue) and to push (↗, green) against its upstream as of the last fetch,
  in WebStorm's colors and with its 99+ for more, and a
  yellow mark while a rebase, merge, cherry-pick or revert is in progress. Its tooltip names the
  repository folder and the upstream.
- **Commit graph**: colored lanes, merges, ref labels (`origin & main`, tags, HEAD), commits not
  reachable from HEAD are dimmed.
- **Filters**: text or hash (with regex `.*` and match case `Cc`) in a search across the full width of the
  Commits section; Branch, User, Date and Paths in a row under it.
- **Branch tree**: HEAD, Local, Remote and Tags, with branches grouped into folders by prefix (`feature/`,
  `fix/`); search by name. Click a branch to filter the log by it
  (click again to show all branches), Ctrl+click (Cmd+click on macOS) to add it to the branches shown or take it out, or
  double-click to jump to its commit. A local branch's upstream shows in its tooltip, not next to its name. Right-click for checkout, new branch from it, rename,
  delete (local only; an unmerged branch asks first), merge into the current branch and rebase the
  current branch onto it. The keys of the Files tree below work here too; Enter filters by the branch.
- **Files of the selection**: the changed files of all selected commits as a folder tree with status
  letters (added, modified, deleted, renamed) and path search. One button in the header folds all folders, or
  opens them when some are folded (`Shift+E`); the one next to it hides the folders: the files then stand in one list, in the same
  order, each with its folder after the name. In a path, here and in the Diff tab, the last name stands out and the folders before
  it are muted; where room is short they are cut, not the name, and the tip has the whole path. For each file the diff runs from its
  state before the earliest selected commit that touched it to its state after the latest one, so a
  selection across a merge works too. A click (or Enter) opens the file's diff in the Diff tab.
  Tree keys (here and in the branch tree): ↑ / ↓ move between rows, → opens a folder or steps into it,
  ← closes it or steps up to the parent folder (from a note, to its file), Space opens or closes a
  folder; each tree is one Tab stop, and a redraw keeps its scroll position.
- **Review** beside Refresh opens the committed changes on HEAD, from its common ancestor with
  the local `origin/HEAD`. A repository with one differently named remote uses its default branch.
  The Files section opens and the other sections fold. Expand Commits to search and filter the log.
  All branch changes stay in Files, including commits outside the loaded log page. New commits
  update the open diff automatically. Turning Review off restores the previous journal selection.
  Comments can be read, written and sent in Review. In Files, click a note to open its lines.
  The strip by the file scrollbar locates comments and drafts in different colors. A click centers
  the file. A collapsed folder collects the marks of its descendants.
  **One commit or a run** in Review: click a commit of the branch in Commits to review only its changes
  (from its first parent, a merge commit too), or Shift+click another one for the run between them;
  Ctrl+click acts as a click. ↑ / ↓ (with Shift: the run) move the view like a click; a held arrow loads
  the view of the commit it stops on when the key comes up. While Review is on, its button is red, each commit
  of the branch carries a thin red mark in a column of its own before the graph, and Commits says "N in review";
  the commits of the view are selected as in the journal, and the whole branch selects none. Files says only how many files the view has; the Diff tab names the view
  (`e5f6a7b «Fix parser»`, or `c3d4e5f…e5f6a7b · 3 commits` for a run). **Whole branch** in the Files header, or Esc in Commits, goes back. A
  commit below the branch (its base) only shows its details. The view stays put while the agent commits:
  a banner in Files says "New commit 9a8b7c6 «Refactor»" (or "New commits: 3"), and **Show** opens the
  commits made since the view was picked, down HEAD's first parents to the first commit the branch already
  had then, so an amended HEAD opens alone and a merged side branch adds nothing reviewed before. When a commit of the view leaves the branch (amend, rebase),
  the panel says so and shows the whole branch; notes and drafts stay. The view comes back with Review's
  other choices for the worktree and branch. Files lists and marks only the notes the view shows.
- **Details section**: one row per selected commit (short hash, title, author); click a row to expand
  the full message, author, committer, date and branches. A single selected commit is expanded at once.
- **Diff tab**: one editor tab per repository; the next file you open replaces its content. The tab's
  selection and the file it shows are kept in the plugin's storage: Orca stops an idle plugin worker and
  starts a new one on the next request, and the new one shows them again instead of the placeholder. It is
  laid out after WebStorm's diff: one row of icon tools, each named with its key in its tooltip (↑ / ↓ the
  changes, ‹ / › the files with "1/12 files", Side by side and Unified, **Wrap long lines**, **Whole file**,
  **Go to file**), the file's path with its name in bold, "N changes" (the blocks F7 goes through),
  then the review's notes count and **To agent**; under it, the revision of each half with a lock, its short
  hash and path. **Side by side**: each half runs on with its own text, without empty rows for what only the other one has;
  the line numbers stand in the middle, and a band between them joins the two sides of a change: green for added lines,
  gray for deleted ones, blue for lines changed in place, whose changed words are marked stronger. The words are compared over
  the whole block of changes, not line by line. The halves scroll as one, down and sideways: the half under the pointer
  leads and stops at its own end, the other follows as far as it goes and joins again on the way back. A selection stays in
  the half it starts in. An added or a deleted file has one half. **Unified** shows a changed line deleted and added, in one column.
  Four unchanged lines stay around a change; the rest is folded into a wave, which a click (or Enter) opens in that
  place, while **Whole file** opens them all. The wave names the function or type the code under it is in when its
  first line is hidden: the outermost one, as git names a hunk, for languages that start a declaration at the edge of the line.
  Long lines do not wrap: the wheel with Shift, a sideways gesture or a selection dragged past the edge scrolls a half
  sideways, while the line numbers and the notes stay; **Wrap long lines** wraps them instead, and the choice is kept like
  Side by side and Whole file. Syntax
  highlighting for 24 languages, in the colors the **Diff colors** setting picks. **WebStorm** (the
  default): WebStorm 2026.2's Islands Dark and Islands Light, the editor background included, gray
  deleted lines and blue changed ones, in JetBrains Mono with WebStorm's line height
  (1.2 of the font's height, 21 px at 13 px), the font bundled with the plugin. **Orca**: the colors and font of
  Orca's file editor with a theme that brings no editor colors of its own (Monaco's dark and light themes),
  because Orca does not pass a theme's editor colors to plugins
  ([stablyai/orca#40879](https://github.com/stablyai/orca/issues/40879)); a theme with its own editor
  colors shows other colors in Orca's editor. There a line changed in place is red on the old side and green on the new one. The highlighter knows tokens, not meaning: it cannot tell a
  local function from a global one the way WebStorm does, so a few names are colored by their place
  instead (parameters plain, object keys and properties as fields). A change of the setting applies at
  once. The code has the size of Orca's file editor, and Orca's editor zoom (Ctrl with +, - or 0) changes both; the line at the
  top of the view stays there. Toggle **Whole file** for full context: a 5 px map of the whole file then runs along the right
  edge, past the scroll bar, with a mark for each block of changes (green added, blue modified, gray
  deleted: the colors of the file statuses) and, over them, a yellow mark for each review note (faded
  when resolved). The marks are measured from the rows shown, so they follow wrapped lines and opened
  cards; a hover names the lines (and the note's first line), a click scrolls there. Jump between
  changes with F7 / Shift+F7, which bring a change to a third of the view, where the halves are level, and between the files of the selection it was opened from with ← / → (keys or header buttons) or Alt+↑ /
  Alt+↓ (counter "3/5 files"); a held key runs through the counter and loads the file it stops on when it
  comes up, since Orca refuses a plugin more than 120 requests in 10 s; the panel's Files section highlights the file the tab shows. Orca builds
  the tab anew each time it is shown again (another tab of its group was in front): it says "Loading…" until the
  worker answers, then opens where it was scrolled to (same opening, file and Whole file; cards of notes that come in
  after it above that place push it down), and a note being written comes back in its editor with its text and
  images. Drafts retain their text and attachments across file changes and updates to HEAD.
  **Go to file** (**Перейти к файлу**), beside **Whole file**, opens the displayed file's working
  copy in Orca's editor and opens the built-in Explorer with the file selected. The Explorer's root
  and name filter can limit which files it reveals. The plugin reports the file as unavailable if it
  is missing from the workspace or reached through a symbolic link.
  The Discussions and drafts button in Files also opens the review when the final diff is empty.
- **Review notes** in the Diff tab: select text and press **Note** or `Ctrl+Shift+A`.
  Enter saves the note, Shift+Enter adds a line and Esc cancels. The selection stays on the side of the diff where it started. The worker keeps the original side, file content, quoted range and discussion ID.
  When lines move, the note follows them. A changed range goes in **Outdated** and its inline
  card returns if its original range can be placed again. Open or resolve the discussion explicitly.
  Existing threads keep messages, images and send history. Unassigned older discussions can be
  included in the current review from the list. A note is a
  **thread**, as in Azure DevOps pull requests: its card stands under the last selected line, in the half of its side in split, with the selected text
  outlined (a thin yellow line over a light yellow fill, which holds on green and gray changed lines alike), and is no wider than 760 px, so its buttons stay next to its text. On top, where the note
  is ("Line 40 · new") and the thread's state (Resolved; Sent, no answer yet; Not sent; or the verdict of
  the agent's last answer and Fixed); once the agent has answered, a rail on the card's left repeats the
  verdict's colour (yellow: it asks you; blue: answered or refuted; green: confirmed). Below, the messages
  oldest first, each with an avatar, its author (You, or Agent and its kind) and its time; messages of
  one author that follow one another within 5 minutes and went out with the same send (or are all unsent)
  share one head, and their own time shows in the gutter on hover. An agent's message carries its verdict
  and Fixed unless the thread's state already says it. Not sent shows on a message only when the thread
  has sent ones too; otherwise the state says it. A message's Edit (only on your own messages not sent
  yet: sent text stays as the agent saw it) and Delete show on hover or keyboard focus. At the bottom,
  in one row: **Reply…**, Send again while a send has no answer, **Resolved** (**Open again** on a
  resolved thread) and Delete the thread; in a card narrower than 520 px with Send again, Reply… takes a
  line of its own. Deleting the last message deletes the thread; an agent's answer you delete does not
  come back. Every Delete of a thread or a message, here and in the Notes list, asks once more in place:
  the first press turns the button red, the second deletes; moving the focus away, Esc or a redraw of the
  thread leaves it as it was. Delete the thread says "Press again to delete" on the button; a message's
  Delete stays an icon and lights the whole message up red instead (its tooltip says it, as in the Notes
  list), so the words cover nothing. **Reply…** opens the same editor as a new note in its place, with
  Attach a file, the keys (Enter saves, Shift+Enter adds a line, Esc cancels, Ctrl+V pastes an image) and
  the thread's buttons under the field; the reply stays unsent while the thread waits for an answer. A
  resolved thread folds to one line (Resolved, the start of its first message and the count of messages)
  that opens on a click; open, its head closes it again; it takes no reply and is not sent until
  **Open again**.
  One editor is open at a time: typed text or attached images are not dropped for another one.
  **Images** go with a new note or a reply: paste one into the editor (Ctrl+V; text pasted with it goes in
  as text), or press **Attach a file**
  (the image-plus icon under the field) for a path field that suggests the images and folders of the folder typed so far, with
  the keys of the skills' field below (a full path, `~/…` or from the repository root); closing the field
  clears what it said under it. A message takes up
  to 5 PNG, JPEG, GIF or WebP images of up to 5 MiB each; they stand under the field, each with × to take
  it off, and a refused image says why under the field. A message needs text: Enter with images and no
  text says so under the field. An edit keeps the message's images as they are.
  A message shows its images as thumbnails 96 px high under its text; a click or Enter opens one over the
  tab with its name and size, and Esc, a click outside it or × closes it. Links open
  in the browser. **Notes** opens the active review's discussions. **Outdated** and
  **Unassigned in this worktree** show each thread whole, with the code it was written on, and a button that sends the one or takes the other
  into the review; a click on a group's name folds or unfolds it (**Unassigned in this worktree** starts folded).
  In the view of a commit or a run, a note shows on the version it was written on and on later ones,
  never on an earlier commit (a note written in the whole branch is hidden in the views of its older
  commits), and not where the view lacks its file. A note whose lines the view rewrote stands on the
  old side with **Changed in this commit** (**Changed in these commits** for a run). Whether a thread
  is outdated is still decided by the whole branch: one the view can place stands at its lines with
  **Outdated · changed in 9a8b7c6**, the commit that last stopped its lines from carrying (the plain
  Outdated when history was rewritten); in the Notes list, the Outdated label's tooltip names it. A
  live thread the view does not show is marked **Not in this view** in the list, and a click opens it
  in the whole branch. A note saved in a view keeps the view as its range, and a draft keeps the
  version it was started on. A commit of the agent between showing and saving no longer refuses a
  note, a reply or a send: the review shown only has to be the branch's HEAD or an ancestor of it. The drafts list keeps a draft accessible if
  updated code removed its original anchor. Select new lines to continue it. Opening the list loads
  the notes again, so the agent's answers are read then too. Notes are kept in the plugin's storage, up
  to 200 per repository (see Limitations). When the notes cannot be loaded, the answers cannot be saved,
  or a delete, Send again, Resolved, Open again or the opening of a note's commit is refused, the Notes
  button's text and border turn yellow, its tooltip says why, and so does
  a line at the top of the list.
  **On uncommitted files** (opened from Changes) notes need neither the review mode nor a base branch. A note is about the version of the file
  shown: the plugin stores that version as a git blob, so the note follows its lines when the file changes, goes to **Outdated** when they do,
  and after the commit stands in the review of the branch; Changes then lets it go. The review does not call it outdated while its code is not committed.
  While a note is being written, the file under it is not read again, so the text and its lines stay. The agent is told that the code is not
  committed, and for lines changed since, how to print the version the note is about. Files over 5 MiB, links and submodules take no notes.
  git's clean-up may drop such a version two weeks after it was stored if the file was never committed as it was: the note is then outdated.
- **Send notes to an agent**: **To agent** in the Diff tab's header, with the count of unsent
  notes (shown while a note is unsent), opens a menu of agent kinds (the ones Orca lists, plus claude and codex; the last one used
  first): all eligible unsent notes in this review (outdated threads too while they were never sent;
  one sent before goes again only on its own), or only those of the file shown. **A chat gets the notes in the message itself**:
  each with its file, lines and commit, a `Reviewed in:` line with the `git diff` and `git log` of the range it was written in, an `Outdated:` line when HEAD changed its lines, as the Notes list marks it, with a `Changed by:` line naming the commit that changed them when it is known, the selected text, your new messages and the path of its answer file. Your next message in a thread goes alone: the earlier ones are only named, in `notes.md`, for an agent that does not have them. The rules of answering are in one guide, `.orca-git-log/guide-<hash>.md`: every message names it, and the agent reads it when it is not in its context, so once per chat and again after a compaction. The name comes from the text: other review skills or a new version of the guide make another file, which the agent reads; the older ones stay.
  The plugin writes a folder `.orca-git-log/review-<id>/` in the workspace with an empty `answers/` and, when the message names it, `notes.md`: the whole threads, oldest message first, with the new ones marked NEW and each answer of the agent naming the messages it answers. The agent writes one answer file per thread, stored as the agent's message of that send. A terminal agent, and a chat when the notes take more than 16,000 characters, gets one line that names `notes.md` and the guide. The plugin adds `.orca-git-log/` to the repository's
  `.git/info/exclude`, marks the notes sent and starts a new agent in that workspace with that line, or sends the message to
  the agent you picked. If the agent does not start, the folder is removed and the notes go back to unsent;
  the reason shows under the button. The next send goes to that same agent, typed into its terminal, while the terminal is open in the focused workspace, the agent is `done` and the repository's path holds no character a shell reads specially; the menu then offers "to the same agent" instead of the kinds. A busy or closed agent means a new one: pick a kind. If the terminal does not take the text, the send is undone and the next one starts a new agent. 
  The menu also lists the agents running in the workspace now, main agents only (an agent's subagents and the agents
  orchestration dispatched are never listed): each chat of the workspace, as "Chat claude: <the start of its title>", and each
  terminal agent of the focused workspace, as "Terminal …", but the same agent's terminal. A chat takes the notes whatever it is
  doing: a busy chat queues them behind its current turn. A terminal agent takes them only when it is `done` (otherwise its line
  says busy) and only when the prompt can be typed, as for the same agent. The plugin reaches chats through Orca's CLI: `orca-ide`
  on Linux (where `orca` is GNOME's screen reader), `orca` on macOS and Windows: the plugin's **Orca CLI for chats** setting (a full path,
  `~/…`, or a name looked up in the absolute folders of `PATH`), else `ORCA_CLI_COMMAND` once Orca passes it to plugin workers
  ([stablyai/orca#55770](https://github.com/stablyai/orca/pull/55770)), else the command looked up in the absolute folders of the
  `PATH` Orca gives the worker. With an AppImage-based Orca on Linux (the AppImage, or a package that runs its `AppRun`, such as
  the AUR's) that lookup finds Orca itself: `AppRun` puts the app's folder, whose `orca-ide` is the app, first on `PATH`
  ([stablyai/orca#55758](https://github.com/stablyai/orca/issues/55758)). There register the CLI in Settings → General → Orca CLI
  and give the plugin the file it writes, `~/.local/bin/orca-ide`: in the **To agent** menu, "Chats: set the Orca CLI…"
  opens a path field with suggestions, and the path is saved to the setting only once that CLI is found and has
  `agent send` (otherwise the field says why). The CLI must have `agent send` (Orca
  1.4.304's has, 1.4.271's has not), so a registration left by an older Orca counts as none: register the CLI again. Without a CLI that can send, the menu offers that field and lists terminal agents only, and the plugin's log (`orca plugin logs`) says why: no CLI in `PATH`, or the CLI's own refusal. A send to an agent of the session is undone as above when it does not take the notes (a chat that
  closed since the menu opened, a refusal, a terminal that became busy), and it leaves the same agent as it was. One send per repository runs at a time, and a note waits for one
  answer at a time: while its last send has no answer it shows "Sent, no answer yet" and is not sent again.
  A message may carry up to 5 images (PNG, JPEG, GIF or WebP, 5 MiB each). The worker keeps each as a file `.orca-git-log/images/<12 hex of its sha256>.<kind>` (the same bytes make one file; a file goes when no message uses it any more, and an upload never attached to a message goes a day later), an `Images:` line under the message lists their full paths (in `notes.md` the message's text is indented, so a line of text never passes for it), the guide tells the agent to open them, and an answer file that shows `![caption](file.png)` of a file right inside its `answers/` folder (the bare file name, as the guide tells the agent) brings that image into the agent's message.
- **Review skills** of a repository: the button beside **Notes** (a flexed biceps) sets up to 10 skills the agent
  takes first, in their order, before the project's own rules and skills and the plugin's guide. A skill
  is an `.md` file or a skill folder, as a full path, `~/…` or from the repository root (a trailing `/`
  is dropped), and must exist when it is added; one gone from the disk since can stay or be removed.
  **Add a skill** opens a path field that suggests the `.md` files and the folders of the folder typed
  so far: ↑ / ↓ pick, Enter or Tab take a suggestion (a folder opens in the field, a file is added), Done
  or Enter with no suggestion take the typed path (while the suggestions for what was just typed are on
  their way there are none), and with nothing typed close the field; × removes a skill. A refused path shows under the field, a refused removal
  under the list. When notes are sent, the guide lists the skills that exist then, each once, as full
  paths in order, and tells the agent to read them first. The skills are kept in the plugin's storage.
- **Answers under the notes**: the agent writes one file per note to `answers/<note id>.md`: `verdict:
  answered | confirmed | refuted | unclear`, optionally `fixed: yes | no`, a blank line and a very short markdown
  answer: the answer itself with the facts (code, `file:line` or a screenshot of the design mockup). The plugin's
  guide (`.orca-git-log/guide-<hash>.md`) tells the agent that a note is a question, a request or a claim: a
  question is answered (`answered`, no code changed), a request is made at once, a claim is checked and fixed when
  it holds; a note that is wrong is argued with — the fact and what to do instead — and "I did not change this
  code" is not an answer. The review skills of the repository and the project's own rules come before the guide:
  a rule of the guide that contradicts them does not apply, the rest of it applies with them. An image link in an
  answer stays text (caption and address); the image of a file right inside the send's `answers/` folder also
  shows as a thumbnail under the agent's message. The plugin reads
  them when the agent's status changes and when the notes are listed, and shows each answer in its thread
  as the agent's message, with its verdict label, "Fixed" and the markdown. An answer file the agent rewrites replaces the answer shown the next
  time the answers are read. Deleting the last note of a send, or Send again on it, removes its folder.
- **Looks like Orca**: the sidebar is drawn as Orca draws its own: section headers in its small
  uppercase labels with the count on the right, no lines between sections, [Lucide](https://lucide.dev)
  icons (the set Orca uses), outline buttons, its field and icon-button sizes. Colors come from the
  current Orca theme, light or dark: backgrounds, text, borders, inputs and the focus ring, selection,
  menus, dialogs, buttons and corner radius (its 20 `--orca-*` tokens). Notices are tinted green
  (done), red (error), blue (info) and yellow (warning). What Orca does not pass follows WebStorm
  (Islands Dark and Islands Light): file status colors, graph lanes and ref icons; the code in the Diff
  tab follows the **Diff colors** setting (JetBrains Mono, bundled, with WebStorm's colors). Orca does not pass its app font to plugins yet
  ([stablyai/orca#42575](https://github.com/stablyai/orca/issues/42575)), so the plugin uses Orca's own
  fallbacks: Geist when installed, else the system sans-serif, and for code the system monospace font.
- **Multi-select**: click, Ctrl/⌘-click, Shift-click, arrows, Page Up/Down, Home/End, Ctrl+A.
- **Keyboard, like lazygit**: keys while focus is in the panel and not in a field, menu or dialog.
  They go by the physical key, so they work in any keyboard layout; `?` lists them all, and tooltips
  name them ("User (Shift+U)"), and so does the right edge of each menu item. The rule: a letter acts
  on the commits or the branch under the cursor (it runs that menu item), Shift+letter acts on the
  panel itself (filters, toggles, folding, Refresh, Fetch) and pressing it again undoes it, and Space
  opens the menu of what is under the cursor (on a folder row Space opens or closes it). A letter
  whose item is greyed out says why, as the menu's tooltip does; one the menu leaves out says it does
  not apply.
  A letter that changes the repository asks first: Cherry-Pick, Revert, Merge, Undo Commit, Fixup, Drop
  and Rebase onto get a confirmation (also from the menu), the others open their own dialog, except
  Checkout, which asks only when uncommitted changes are in the way (see below).
  - Anywhere in the panel: `1` to `5` go to Branches, Changes, Commits, Files and Details, down the column (a folded
    section opens first); `0` brings up the Diff tab as it was left (or, if the repository has none
    yet, opens the current file of the selection); `Shift+Z` folds or unfolds the current section;
    `/` searches it (Branches, Commits and Files have a search field); `Shift+R` Refresh (the banner says
    when it is done); `Shift+F` Fetch; `Shift+K` Push.
  - Branches (the row under the cursor): `o` Checkout (a remote branch: as a local one; a tag:
    its revision), `n` New Branch from it, `l` Show Only it / Show All, `y` Copy Name, `r` Rename,
    `d` Delete, `m` Merge into Current, `b` Rebase Current onto it, `g` Restore to a backup.
  - Commits (the selection): `y` Copy Revision Number (also Ctrl+C), `c` Cherry-Pick, `p` Create
    Patch, `o` Checkout Revision, `g` Reset Current Branch to Here, `v` Revert, `z` Undo Commit, `r`
    Edit Message, `f` Fixup, `s` Squash, `d` Drop, `i` Interactively Rebase from Here, `n` New Branch,
    `t` New Tag.
  - Commits: `Shift+B` `Shift+U` `Shift+D` `Shift+P` open the Branch, User, Date and Paths filters,
    and clear a filter that is set; `Shift+X` regex, `Shift+C` match case. In an open filter ↑ / ↓
    move through its options (Date: through its presets), Space or Enter picks one, and Esc closes it
    and goes back to the commit list.
  - Files: `Shift+X` regex, `Shift+C` match case, `Shift+E` expands all folders or collapses them when all are open.
  - Details: ↑ / ↓ move between the commits, Enter or Space opens one.
  - Diff tab: `F7` / `Shift+F7` go through the changes and ← / → through the files, Tab goes to a wave and Enter
    opens it, `Shift+S` switches between Split (side by side) and Unified, `Shift+W` Whole file,
    `Ctrl+Shift+A` adds a review note on the selected text, once you click into the tab. `0` only
    brings the tab forward, and a click takes you back to the panel: Orca gives plugins no way to move
    keyboard focus between the panel and the tab.
  - Changed in 0.4.0, to follow the rule: `f` fold is now `Shift+Z`, `r` Refresh `Shift+R`, the filters
    `b` `u` `d` `p` are `Shift+B` `Shift+U` `Shift+D` `Shift+P` (pressed again they clear, so the old
    Shift+letter clear is the same key), `.` regex `Shift+X`, `c` match case `Shift+C`, `e` / `c` in
    Files one `Shift+E`, and `s` / `u` / `w` in the Diff tab `Shift+S` / `Shift+W`.
  - Esc in a search clears it; in an empty search it goes back to the list. A thin line along the left
    edge marks the section the keys act on and stays there while focus is outside the panel.
- **Right-click menu** with icons (or Space, Shift+F10), each item with its key:
  - Copy Revision Number (`y`, Ctrl+C), Cherry-Pick, Create Patch… (`git format-patch` of the selection,
    oldest first, copied to the clipboard or saved to a file inside the repository only: a path
    outside it (such as `~/Downloads`), inside `.git` (under any name that reaches it) or through a
    link is refused; the file gets git's bytes as they are, and a patch with file content that is not
    UTF-8 can only be saved)
  - Checkout Revision, checkout a branch at that commit, check out a remote branch as local. Leaving a
    detached HEAD that holds commits on no branch asks first and offers a backup branch. A checkout (or
    a new branch checked out at another commit) that would touch uncommitted changes asks first and
    lists them: **Stash and Switch** puts the changes, every untracked file and the ignored files the
    target would overwrite into a new stash named `git-log: <from> → <to>, <time>`, then switches (the
    banner naming the stash stays until you close it);
    **Switch with Changes** takes them along as git does, only when nothing would be lost (an ignored
    file where the target puts one is deleted by git without asking, so that case needs the stash).
    A repository of its own (a clone, not a submodule) where the target puts files refuses the checkout:
    git would overwrite or delete what is in it, and no stash can hold it.
  - Reset Current Branch to Here… (soft / mixed / hard / keep), Revert Commits, Undo Commit
  - Edit Commit Message…, Fixup, Squash Commits…, Drop Commits, Interactively Rebase from Here…
  - New Branch…, New Tag…
- **Undo** banner after each rewrite (resets back to the previous HEAD with `--keep`). Rewrites and rebase
  onto move only the current branch, whatever `rebase.updateRefs` says, so Undo restores every branch
  they moved.
- **Backup before risky operations**: the confirmation offers to save a backup branch or tag first (see
  [Backups](#backups-before-risky-operations)).
- Commits already pushed to a remote branch trigger a warning before they are rewritten: by Edit Commit
  Message, Fixup, Squash, Drop, the interactive rebase, Undo Commit or Rebase Current onto This.
- An action runs in the repository its menu was opened on. If the workspace switches to another
  repository while a dialog is open (or, for an action on the current branch or a checkout, HEAD
  moves), nothing runs and a banner says so. The worker checks HEAD once more right before it runs
  such an action, and Undo runs only while HEAD is still where the action left it. Merge, rebase onto
  and deleting an unmerged branch run only while that branch is still at the commit the menu showed.
  New branch, rename and checkout refuse names git would expand, like `@{-1}`, names under `refs/`
  and names shaped like a full commit hash; checkout takes only a local branch (`git switch --no-guess`) or, for
  Checkout Revision, a full commit hash given as `<hash>^{commit}` so that a branch named like the
  hash cannot take its place, and merge and rebase onto take the branch's full ref. Warnings git
  prints while an action succeeds show in the banner under its message.
- While a rebase, merge, cherry-pick or revert started elsewhere (a terminal) is stopped, the worker
  refuses every action that moves HEAD or touches the work tree, and the menus disable them; a new
  branch without checkout and a new tag still work. A cherry-pick or revert that left only its todo
  list (`.git/sequencer`) is named as such, with `git cherry-pick --quit` (or `git revert --quit`) as
  the way out.
- In a shallow clone (`git clone --depth`), the commit the fetched history starts at cannot be
  rewritten, reverted, cherry-picked or undone, and the current branch is not rebased onto a branch
  whose merge base was not fetched: git would take that commit for the first commit, cut the branch
  off its history or bring back or delete files. The message says to fetch the rest with
  `git fetch --unshallow` first.
- Every git command the worker runs, where its input comes from and how it is checked is listed in
  [docs/git-safety.md](docs/git-safety.md).
- **Refresh** re-reads the log and branches, as many commits as were loaded (in pages of 2,000, the most a
  worker answer holds); when it fails, the commits and branches read before stay and the banner says why. A
  branch filter on a branch deleted or pruned outside the panel drops that branch, and HEAD takes the place of
  the last one; **Fetch** runs
  `git -c fetch.parallel=2 fetch --all --no-prune --no-prune-tags` (so `fetch.prune`,
  `remote.<name>.prune` and `fetch.pruneTags` in your config delete neither remote branches nor local
  tags such as backups) and reports the result in the banner. It never asks for a password itself: it
  works through git's credential helpers and SSH keys. Orca passes the desktop session to the plugin's
  worker (from 1.4.262), so a credential helper on the session bus (libsecret: GNOME Keyring, KWallet) works,
  and a locked keyring may show its own unlock dialog; a key held by the SSH agent reaches git when Orca
  itself was started with `SSH_AUTH_SOCK`.
- Live refresh when the repository changes (commits, checkouts, fetches, rebases from a terminal). A
  panel that moves to another repository stops watching the one before, unless another panel shows it.
  It follows refs, HEAD and stopped operations, in a linked worktree too, not the index: `git status` in
  another worktree (an agent's) reads nothing again. Orca stops an idle worker and its watcher with it; the
  panel watches again when the next worker starts, and meanwhile refreshes when it gets the focus.

## Returning to a worktree

Each worktree has its own Git panel selection, including linked worktrees of the same repository. For example,
filter worktree A to a topic branch, select two commits and open a changed file. Switch to worktree B for the
first time and the log opens on HEAD with no commits selected. Return to A or reopen its panel and both commits
are selected again. The Files section scrolls to the highlighted file. Press Enter on the file to reopen its diff.

- The saved filters include branches, the applied commit search, users, dates and paths. An explicit choice to show all
  branches is remembered too.
- Commits are restored by hash. New commits at the top can move a selection to a later page. If a branch has been
  deleted, the panel keeps the surviving branch filters and falls back to HEAD when the last one disappears and
  HEAD has a commit. Only commits still in the filtered history are selected. The file highlight clears if the
  restored selection no longer changes that file.
- When Workflow’s **Show the commit in Git** command opens the panel, it searches HEAD and then all branches for the
  requested commit, even if a saved filter would hide it. If the panel is already visible, it can pick up the
  request at its next start within 30 seconds. With Review on and the commit in the reviewed branch, Review stays on
  with the view of that commit and Commits expanded on its row; otherwise Review turns off and the journal shows it.
  [How another program opens a commit](docs/reveal.md)

## Where it shows

- **Right sidebar panel** "Git", the plugin's only view: the Branches, Commits, Files and Details
  sections in one column. In a narrow column the message wraps to two lines, with the full text on hover.
  Each row fits its message and the smaller, muted author and date below it. The graph's node aligns with the first line.
  Its lanes are 10 px apart in this layout.
- **A commit shown from another program**: the Workflow plugin's «Показать коммит в Git» opens this panel on the
  repository of a task's commit and selects the commit in Commits. The request waits in a private file the panel
  takes when it starts; the contract is in [docs/reveal.md](docs/reveal.md).
- **Diff tab**: opens when you click a file in the panel. Orca has no API for a plugin tab without a
  file, so the tab is a custom editor on a small anchor file, `.orca-git-log.gitdiff`, that the plugin
  writes at the root of the workspace holding the repository and adds to `.git/info/exclude`, so it
  never shows up as untracked. It is opened only in a workspace whose repository is the panel's. The
  plugin creates the anchor once and never replaces or writes through anything else of that name (a
  file of yours, a link, a folder): then the tab does not open and the panel says why. An
  anchor `.orca-git-log.gitlog` left by an earlier version (with a full "Git" tab) stays hidden the
  same way and can be deleted.

## Install

```sh
orca plugin install https://github.com/predmaxim/orca-git
```

Installed from the Git URL the plugin gets the id `predmaxim.git-log`. Orca first lists the access it
asks for and prints the command to re-run with `--approve <fingerprint>`. Check that the listing names
"Git" with the version you expect before you approve. If the original plugin is
installed too, turn it off so the two do not both show: `orca plugin disable emamalet.git-log` or
`orca plugin uninstall emamalet.git-log`.

Without a version Orca installs the newest `vX.Y.Z` tag of the repository, and only falls back to the
default branch when there is none. This fork keeps the upstream tags `v0.1.5` and `v0.1.6`, which hold
the original "Git Log" plugin; this plugin starts at `v0.2.0`. To install one version, name its tag:
`orca plugin install predmaxim/orca-git@v0.2.0`.

Requires Orca 1.4.262 or later and git 2.31 or later on the `PATH` (or set **Git executable** in the
plugin settings): the Files list, and so the Diff tab, need `git log --diff-merges` (2.31), and the
actions were not checked on older git. With git 2.30 the panel still shows the log and commit
details and saves patches, but the Files list fails, and the panel refuses every action that changes
the repository, backups included, and says which version it found; if `git version` cannot be read,
nothing is refused. The plugin runs as a `trusted-worker`: it starts `git` with your user account.
It starts git by its full path: a bare name is looked up only in the
absolute folders of `PATH`, never in the repository or through an empty or `.` entry, and a relative
**Git executable** is refused, so a `git` or `git.exe` inside a cloned repository never runs.
Variables such as `GIT_DIR` that would point git at another repository are removed from its
environment, and its `PATH` keeps only absolute folders, so nothing git starts by name (`cp`, `ssh`,
`gpg`) comes from the repository.

Review notes need four more permissions: the plugin's own storage for the notes (`storage:own`),
starting agents (`agent:launch`), reading their status (`agent:read`) and typing into an agent's
terminal (`terminal:send`): after an update that adds them
Orca asks for approval again. Sending notes to a chat runs Orca's CLI (`orca-ide agent list`, `orca-ide agent send`) from the
worker, which no capability covers: Orca's host API cannot send to a chat yet
([stablyai/orca#43729](https://github.com/stablyai/orca/issues/43729)), and the plugin moves to it when it can.

### Develop

```sh
orca plugin dev load .          # loads as local.git-log; prints a fingerprint, re-run with --approve <fingerprint>
orca plugin test .              # worker and graph tests on temporary repositories
orca plugin validate .
orca plugin shot local.git-log --panel log
orca plugin shot local.git-log --editor <repo>/.orca-git-log.gitdiff   # the Diff tab, once a file was opened from the panel
orca plugin dev unload local.git-log   # back to the installed predmaxim.git-log, so two "Git" panels do not show
```

To run the plugin from its source all the time, instead of an installed release, load it from a checkout of `main`
that nobody edits, then uninstall the released copy so only one "Git" panel shows. Not from the checkout you or your
agents work in: Orca reloads a development folder on every change in it except under `.git`, `.orca` and
`node_modules` ([stablyai/orca#43533](https://github.com/stablyai/orca/issues/43533)), so an edit in an agent's
worktree under `.claude/worktrees/`, or anything a tool writes into the repository, would start the worker, the panel
and the Diff tab again, and they lose the selection, the scroll and the text being typed.

```sh
git worktree add --detach ~/Projects/orca-git-log-dev main
orca plugin dev load ~/Projects/orca-git-log-dev     # prints a fingerprint, re-run with --approve <fingerprint>
ln -s ../../scripts/sync-dev-copy.sh .git/hooks/post-commit
ln -s ../../scripts/sync-dev-copy.sh .git/hooks/post-merge
```

The two hooks move that copy to `main` after each commit or merge on `main`, and Orca reloads the plugin then; new
access asks for a new approval. The folder plugin is `local.git-log`, with its own settings and its own stored notes,
apart from those of `predmaxim.git-log`; loading it from another folder keeps them.

The pictures of this page and of the plugin page come from `scripts/pictures/run.sh`: it builds a demo repository with
made-up people, serves the real worker, panel and Diff tab, and takes all five in headless Chromium. It writes over `images/`;
look at them before committing. It needs the Geist font from a checkout of Orca's sources (`GEIST=<path to its woff2>`).

### Release

Orca installs the newest `vX.Y.Z` tag, not the newest commit, so a release is a tag:

1. Raise `version` in `orca-plugin.json`, commit it with the changes, and push the branch.
2. Tag that commit with the same version and push the tag:
   `git tag -a v0.2.1 -m "Git 0.2.1" && git push origin v0.2.1`.
3. Check what Orca would install: `orca plugin install https://github.com/predmaxim/orca-git` lists the
   version and the commit before anything is written.

Without the tag, an install from the URL keeps getting the previous tagged version.

## How history rewriting works

Squash, fixup, drop, reword and the interactive rebase dialog all run `git rebase -i --autostash`
with a generated todo list (`GIT_SEQUENCE_EDITOR`) and messages written to a file, so no editor ever
opens; a message keeps its lines that start with `#`. The selection must be a run of non-merge
commits on the current branch. If the rebase stops on a conflict it is aborted, and the branch is
left exactly as it was. The same happens when a commit becomes empty on the way (it only undoes a
commit you drop, say), which git would otherwise drop silently, folding the next squash or message
edit into the commit below the selection: the banner names that commit; drop or keep both instead.
git 2.45 and later are asked for that stop as `--empty=stop`, older git as `--empty=ask`, the name
it knew then (the worker reads `git version` first). Once git finishes, the worker checks that the
branch holds the planned commits right on top of the commit below the selection; if not, the banner
says so and offers Undo. The history is read with NUL between fields and must be one unbroken
first-parent chain, so text in a commit message cannot add a commit to a rewrite. Messages are read
and written as UTF-8 whatever `i18n.logOutputEncoding` and `i18n.commitEncoding` say. If the
uncommitted changes do not apply cleanly to the rewritten branch, git keeps them in the stash: the
banner says so and offers no Undo. Git gives the changes back without their staging (new files stay
added), and the banner says that too; merge and rebase onto work the same way.

## Backups before risky operations

Squash, fixup, drop, edit message, the interactive rebase, reset (any mode), rebase current onto a
branch, deleting an unmerged branch (`git branch -D`) and leaving a detached HEAD that holds commits
on no branch ask in their confirmation whether to back up first. The box is checked by default: pick
a branch (the default) or a tag and keep or edit the suggested name,
`backup/<branch>-<YYYYMMDD-HHMM>` (`backup/detached-<hash>-…` for a detached HEAD,
with `-2`, `-3`… when the name is taken). Fixup, drop and rebase onto, which ran without a dialog when
nothing was pushed, now show one to make the offer. One operation makes one backup, however many
commits it touches: it points at the old tip of the branch (for a deleted branch, at that branch) and
keeps them all.

- The worker makes the backup in the same request, before the operation, with
  `git branch --no-track <name> <commit>^{commit}` or `git tag <name> <commit>`. An existing branch or tag is
  never overwritten; if the backup fails, the operation does not run (if only saving the stash fails,
  the message names the backup already made).
- The worker checks the name when you press the button, and the dialog stays open with the reason: a
  name git refuses, one under `refs/` or longer than 200 bytes, a taken name, or one that clashes with
  an existing ref folder (`backup/main` and `backup/main/x` cannot both exist).
- A reset first checks the work tree. When tracked files have uncommitted changes, a hard reset can
  also save them to the stash (`git stash create`, then `git stash store`; the work tree is not
  touched). The hard reset is still confirmed, and both dialogs list what it would destroy that the
  stash does not keep. The check compares the target with the index and the work tree
  (`git diff <target>`), so it also covers tracked files deleted or replaced with a folder; a folder
  where a file marked `--assume-unchanged` is tracked, which git diff skips, is searched too. Listed:
  untracked files, ignored ones included, at a path the target has and the index or work tree lacks
  (or inside a folder there), files named like a folder the target needs, and the same inside a
  nested repository of their own, where git does not look: there the plugin checks each folder on
  disk without following links, and a file or link standing where the target needs a folder is
  listed by its own path. First and in bold come the repositories (folders holding `.git`) inside a
  folder the target replaces with a file, at any depth: a submodule the target turns into a file, a
  tracked folder with its own `.git`, or one deeper in a plain folder. The reset deletes them whole,
  with their files and any history kept in them; neither the backup nor the stash keeps them. The
  search reads at most 10,000 folder entries and never follows links; a folder it cannot finish is
  named in bold as not fully checked rather than passed. A folder where the target has a submodule
  is kept by the reset and not listed. With `submodule.recurse=true` in the git config the reset also
  resets submodules: such a folder is then listed like any other, and every submodule of the index or
  the target that is populated (holds `.git`) or holds files of yours is named in bold, since the
  reset resets, removes or checks it out over them. What is inside (uncommitted changes, untracked
  files, commits on no branch) is not checked one by one, and neither the backup nor the stash keeps
  it. Edits to files marked `--assume-unchanged`, which git status and the stash skip but a hard
  reset writes back, are found by hashing those files (`git hash-object`, nothing written) and listed
  in bold; a file git cannot hash is listed too. If the index is too large to read (over roughly
  550,000 files), the dialog says in bold that those files and submodules were not checked, and the
  reset is still offered. A file created after the dialog opened is not listed.
- The banner names the backup and offers Undo and **Show Backup**, which opens its folder in the branch
  tree.
- Backup branches sit in the `backup/` folder of the branch tree, backup tags among the tags. Their menu
  has **Restore <branch> to This Backup…** (`git reset --keep`, with its own confirmation and backup
  offer; git refuses if it would overwrite local changes) and **Delete Backup** (only for `backup/`
  names, and only while the ref still points where the tree showed it).
- **Banner** at the top of the panel: a result or a notice hides after 6 s (15 s with buttons), an error
  after a minute; one that must be acted on (a stash name, git warnings) stays until you close it.
- Settings: **Offer a backup before risky operations** (on) and **Backup kind** (branch). The last kind
  picked in a dialog is remembered there.

## Limitations

- Local workspaces only: SSH, WSL and paired-host workspaces are not supported yet.
- The diff viewer is read-only, and very large diffs are cut after 20,000 lines or 900,000 bytes of text,
  whichever comes first: Orca refuses a worker's answer over 1 MiB. The worker sends a hunk's lines as one
  string, since Orca also counts an answer of more than 10,000 objects as over that limit. In a file past these limits
  the waves do not open, as the whole of it does not come.
- Changed words are not looked for in a block of changes with more than a million pairs of words (a thousand on each
  side): such a block is colored whole.
- The Diff tab steps through the files around the one you clicked that fit in 900,000 bytes of JSON
  (about 3,200 files with 50-character paths, 1,400 renamed ones with 200-character paths): Orca refuses
  a worker's answer over 1 MiB. The panel sends only the selected commits and the clicked file, and the
  worker lists the files again: Orca refuses a frame message over 65 KiB ("message too large", Orca as of
  2026-11-13), which a list of a thousand files exceeds.
- In the journal, the Files section lists a selection while its files fit in Orca's 1 MiB answer: about 3,800 files with
  50-character paths, 1,600 renamed ones with 200-character paths (each file carries the ids of both its sides, for the review notes). A larger
  journal selection shows Orca's refusal. Review loads the complete branch file list in pages.
- The Diff tab keeps its selection, not its files: a new worker lists them again from git, and when the
  selected commits are gone (rebased away and collected), the tab shows its placeholder until you open a
  file again; when the plugin's storage cannot be read or git is stopped at its time limit, the tab shows
  that error instead, and the next read tries again. When the files do not fit in the 900,000 bytes, the new worker centers them on the file the
  tab was on, and a step in a tab that stayed open may then record another file than the one it shows.
- Conflicts during a rewrite, cherry-pick or revert are not resolved in the panel; the operation is
  aborted (or, when Git is left mid-operation by a terminal command, a banner says so).
- With git before 2.47 (seen on 2.34.8 to 2.45.4; fixed in 2.47.0), a `pre-rebase` hook that refuses
  a rewrite or rebase onto leaves your uncommitted changes only in git's autostash: they are gone from
  the files and `git rebase --abort` fails. The banner says so and keeps giving the way back until it
  is done: run `git rebase --quit`, which stores them in the stash list, then `git stash pop --index`
  (or `git stash pop` if git reports conflicts in the index; the changes then come back unstaged).
- Orca from host API 1.7 names the focused workspace, and the panel follows it exactly. Older Orca (1.4.258
  and before) only gives its name and branch: when several workspaces share both (many `main` worktrees),
  the panel matches the focused one through its terminal titles; if that is not enough it asks you to pick,
  and remembers the choice. It does not notice a switch between two such workspaces and can keep showing
  the other one's repository; a file opened from it then opens its Diff tab in that other, hidden workspace.
- Sending to the same agent types the prompt into its terminal blind: only the focused workspace's
  terminals are listed, Orca refuses a terminal outside the active worktree, and nobody checks that the
  agent read it. Otherwise notes go to a new agent in a terminal of the workspace. The model and how the agent
  starts are Orca's choice. "Sent" means Orca started the agent, not that it read the notes. A
  repository whose path holds a control character or a backtick cannot send notes. One whose path holds
  a character a shell reads specially (`' " $ ; & | < > ( ) \ * ? ! # ~ { } [ ]`) always gets a new agent:
  the prompt is never typed into a terminal, so a line that reaches a shell instead of an agent holds no
  substitution, redirection, glob or second command.
- Sending to a chat: "Sent" means the chat accepted the message, not that the agent read it. A CLI that does not answer
  within 5 seconds lists no chats, and a send it does not answer within 20 seconds is undone; Orca may still deliver
  a message whose answer was lost, and the next send then goes again. On Windows only an `orca.exe` or `orca.com` is found.
  A chat's answers show when the notes are listed again, and when its status changes if Orca reports chats in
  `agent.status.changed`.
- An answer appears when the agent has written its file in that form (a known `verdict:`, at most 64 KiB,
  a regular file); anything else is ignored. `fixed` is the agent's word: the plugin does not check it.
- Review notes: up to 200 per repository, each with up to 100 messages. Orca limits a stored value to
  256 KiB, and a thread with all its messages is one value: a message or an answer that does not fit is
  refused with a message; deleting messages or threads you no longer need frees space. Orca's storage
  holds at most 1024 keys and one thread is one key: about a thousand threads across all repositories;
  5 MiB in total. The Notes list carries at most 900,000 bytes of notes (Orca
  limits a worker's answer to 1 MiB): unresolved notes first, then resolved, newest first; a warning
  counts the ones left out.
- Pasting an image into a note needs Orca to hand the pasted file to the Diff tab; whether it does has not
  been checked in Orca yet. **Attach a file** works without it.

## Third-party code

The diff is highlighted with [highlight.js](https://highlightjs.org) 11.12.0 (BSD-3-Clause), vendored as ES modules in `src/vendor/highlight/` (core and 26 language files, 128 KiB, license next to them). They are the npm package `@highlightjs/cdn-assets` byte for byte; the plugin has no build step.

Review notes and the agent's answers are markdown, read with the lexer of [marked](https://marked.js.org) 18.2.0 (MIT): the one file `lib/marked.esm.js` byte for byte in `src/vendor/marked/` (license next to it). Only the lexer is used; `src/ui/markdown.ts` turns its tokens into DOM nodes, never into HTML.

Interface icons are [Lucide](https://lucide.dev) (ISC), the bodies of 47 icons from `lucide-static` 0.469.0 inlined in `src/ui/dom.ts` with the license notice.

The commit list uses [Inter 4.1](https://github.com/rsms/inter/releases/tag/v4.1) (SIL Open Font License), bundled with its license in `src/vendor/inter/`.

The Diff tab's code uses [JetBrains Mono 2.304](https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304) (SIL Open Font License), its Regular and Italic web fonts bundled with the license in `src/vendor/jetbrains-mono/`.

## License

MIT

File and folder icons are the New UI (expui) file-type icons of [JetBrains intellij-community](https://github.com/JetBrains/intellij-community) (Apache-2.0, `platform/icons/src/expui/fileTypes` and `nodes/folder.svg`, commit 2775e0a), vendored byte for byte in `src/vendor/jetbrains-icons/` (84 SVG files, 137 KiB, `LICENSE` and `NOTICE` next to them). Frames can only import code, so `scripts/gen-fileicons.mjs` embeds them into `src/ui/fileicons-data.ts` (142 KiB), which the file tree and the Diff tab draw as data URIs, the light or the dark variant by the `light`/`dark` class on `<html>`.
