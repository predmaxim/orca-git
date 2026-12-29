# PR for stablyai/orca: a custom editor names its tab

Sent 2026-12-28 as [#87565](https://github.com/stablyai/orca/pull/87565) from the branch `feat/plugin-editor-tab-title` of `predmaxim/orca`. The form asks which AI model helped and for a summary from the agent; by the user's decision of 2026-12-28 these two sections say so, an exception to the rule of no AI attribution. The picture is [assets/2026-12-28-orca-tab-title.png](assets/2026-12-28-orca-tab-title.png), served from the branch `pr-assets` of the fork: keep that branch while the PR is open.

Title: `feat(plugins): let a custom editor name its tab`

---

## Linked Issue

Fixes #87518

## ELI5

A plugin can open its own editor in a tab. The tab is always called after the file, even when the plugin shows something else in it. Now the plugin can say what to write on the tab.

## Problem

A plugin's diff viewer keeps one tab per repository and steps through the changed files in it. A plugin cannot open a tab without a file, so every such tab says `.orca-git-log.gitdiff`, whatever it shows. Paged viewers (notebooks, workbooks) have the same problem.

## What Changed

- `orca.document.setTitle(title: string | null)` for custom editors. `null` goes back to the file's name.
- The tab's label, its hover card's heading and the drag preview show the title. The hover card still shows the file's path, the header the full path, and Rename edits the file's name.
- The title shows only while the tab shows that editor. Whatever Orca shows in its place (Source, Changes, another viewer, a notice) brings the file's name back; the editor's frame starts anew when it returns, and names the tab again.
- Titles are kept per tab in memory, so a background tab keeps its name although its frame is unloaded, and two panes on one file have their own. Closing the tab drops the title.
- One line of plain text: line breaks become spaces, control, bidi and zero-width characters go, and it is cut at 120 characters.

Mechanism: the title is a frame event like `editor.viewState`. The newest-wins lane that views had is now shared by both. In a desktop frame, titles have a send window of their own in the preload, so they never use up the one (600 messages in 10 seconds) that edits, save acknowledgments and pongs need. The frame's shell sends one title per task, the newest, and keeps none waiting, so a tab switch loses none. Past 3,000 titles in 10 seconds the preload drops them, the newest too, until the next one is admitted; the plugin guide says so.

## Why

- A `title` in `editor.open` would not change when the editor moves on inside the tab.
- The shared message budget drops events past its limit, so stepping quickly could leave a wrong name; hence the lane.

## Visual Proof

(picture)

## Testing

Linux (Wayland), dev build with a hidden window, driven over CDP with a demo plugin that shows one line of a file per page:

- next page, `null`, blank title, 1,000 titles in 1,000 separate messages (the last one shows within a second, and an edit right after them is accepted), a reset right before a tab switch, a title with a line break, U+202E and U+200B, a title cut inside an emoji, a number (throws)
- another tab in front and back, Source, Changes (straight from the editor too), hover card, Rename, plugin off and on, close and open again, a tab closed while a title waits, a title of joiners only, an editor that stops responding, a bytes editor replaced by the size notice and back, a CSV that grew into Orca's paged viewer, a switch to another plugin's editor that sets no title and back, the same file in two panes

After merging `main` on 2026-12-29, the cases that change the tab's label were run again: Source, Changes, the burst, the reset before a tab switch, the size notice, the CSV and the second editor. The other cases ran before that merge.

The drag preview, macOS, Windows and SSH were not tested.

- [x] I manually tested these changes locally
- [x] No new test files, or each one names the costly regression it catches (one case added to `plugin-frame-guest.test.ts`: a flood of titles must not make the preload refuse an edit or a save reply, which could lose a draft)
- [x] Every added test fails without this change and avoids the test anti-patterns

## Performance

None, because a title is stored only when a plugin posts one, at most 20 times a second per editor, and only the tab it names re-renders.

## Risk

The view-state lane moved to a shared function; if it broke, custom editors would reopen without their scroll and zoom. Its existing test passes. A plain revert backs it out: nothing is saved to disk.

**Level:** Low

## AI Disclosure

Written and tested with Claude Code (Claude Opus 5.6), including this description.

## Review

Summary from the coding agent:

- **Cross-platform:** no platform code, paths or shortcuts.
- **SSH and remote:** the title goes from the plugin's frame to the tab inside Orca's window; no host or RPC change. Not tested over SSH.
- **Agents and integrations:** not touched.
- **Performance:** one small in-memory record per named tab, dropped when the tab closes.
- **UI quality:** the label keeps the tab's width rules, so a long title is cut with an ellipsis; no new styles.
- **Security:** the title is cleaned of control, bidi and zero-width characters, and the file's path stays in the hover card and the header. A frame can name only its own tab. No new capability.

## Agent skill upstream boundary

- [x] Not applicable, or this change copies or mechanically translates no upstream skill-installer source, tests, fixtures, registry entries, path tables, comments, or documentation.

## Notes

- The tab search still lists the tab by its file's name.

## Checklist

- [x] This PR is small and focused
- [x] I explained what changed and why (ELI5, the user-facing before/after, the mechanism, and why over the alternatives)
- [x] I stated the risk: what could break, for whom, and how to back it out
- [x] Before/after screenshots or videos attached for UI changes, or `N/A` with reason
- [x] Screenshots/GIFs/videos use seeded data, fixtures or mockups only
- [x] Self-reviewed for correctness, security, and performance
- [x] Cross-platform, SSH/remote, and path/shortcut impact considered (or N/A)
- [x] `pnpm check:changed` passes (CI runs the full lint, typecheck, test, and build)
- [x] (Outside contributors) I've read the [Community PRs](https://github.com/stablyai/orca/blob/main/.github/CONTRIBUTING.md#community-prs) note
