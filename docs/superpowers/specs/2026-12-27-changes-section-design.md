# Changes: a section with the uncommitted files and a commit form

Date: 2026-12-27. Status: approved by the user and implemented on 2026-12-27; what differs is in "As built".

## Intent

The user wants to see the files changed in the project and not committed yet, to pick what goes into the next commit, and to
commit it with a title and a description, without leaving the panel. Like WebStorm's commit window, only simpler: "it is enough
to have the index, the files in it, the files outside it and the form".

This takes back a non-goal of the first design (2026-11-09: "Commit, stage, uncommitted changes: Orca's source control does
that"). Orca's own Source Control panel stays as it is; both work on the same git index.

## Goals, non-goals

- Goal: one collapsible section, one list, a checkbox per file, a form with a title, a description and a Commit button.
- Goal: a commit holds what the user saw in the index, even with agents working in the same worktree.
- Not now: staging parts of a file, amend, commit and push, discarding changes, changelists, skipping hooks.
- Open, for the day parts of a file can be staged (the user, 2026-12-27: "to think about when we get to it"): how to open what
  goes into the commit and what stays outside of it apart. One idea: a switch in the Diff tab, All / In the index / Outside.

## Approaches

| | Layout | Decision |
|---|---|---|
| a | ![Two groups, the form below](assets/2026-12-27-changes-a-groups-form-below.png) Two groups, in the index and outside it, the form below | declined; it was the agent's pick |
| b | ![Two groups, the form above](assets/2026-12-27-changes-b-groups-form-above.png) The same groups, the form above them | declined |
| c | ![One list with checkboxes](assets/2026-12-27-changes-c-checkboxes-chosen.png) One list with checkboxes | **picked by the user, 2026-12-27**, with the count on the left and Commit on the right |

The source of the mockups: [changes-mockup.html](changes-mockup.html).

## Design

**Place.** The section Changes stands between Branches and Commits: a new commit shows right below the form. It folds and
resizes as the others do. Its header says "2 of 5 in the index". Without changes it says so in one line and shows no form.

**List.** One row per file: checkbox, status letter, icon, name, folder. Tracked files first, then new ones (`?`), each by path.
A file renamed in the index is one row with its old path in the tooltip. A first row, "All files", has the checkbox of the whole list. Since 2026-12-28 a button in the header shows the files in their folders (off by default), each folder with a checkbox for the files shown in it: they go to git by their exact paths, so a file that came since the list was read stays out. The Diff tab then goes through them in the order of the tree.

| Checkbox | Means | A click |
|---|---|---|
| on | all changes of the file are in the index | takes them out of the index; the file itself is not touched |
| dash | a part is in the index (staged elsewhere, or edited after staging) | puts all of it into the index |
| off | nothing is in the index | puts all of it into the index |

A file with a merge conflict comes first with a red `U` and no checkbox: adding it would mark the conflict as resolved. While there is
one, Commit is off and says why.

**Diff.** A click on a row opens the Diff tab on all changes of that file, HEAD against the working copy, with ← / → to
the next files of the list. A new file shows whole, as added. Review notes work there (see "Notes on uncommitted files").
When the list is read again, the open diff is too, with its place kept.

**Form.** Title (one line, required) and description. The message is the title, an empty line, the description. The text is kept per
repository until the commit succeeds, so closing the panel or a refused commit loses nothing. Under them the count of files in the
index and Commit; Ctrl+Enter in either field does the same. Commit is off without a title or with an empty index. When the section
is lower than the form, the whole section scrolls.

**Commit.** Only the index goes in: a file with a dash goes with its staged part, and its tooltip says so. git runs its hooks and signing as
in a terminal; while it runs, the button waits. A refusal (a hook, no name or email, a lock of another git) shows git's own words
under the form. After success the fields empty, and the log, the branches and the list are read again.

**Other writers.** Agents stage and commit in the same worktree, and the list follows the index, so a file of an agent can join it
while the user types. Two guards:

- When the index changes by another hand while the form has text, a line over Commit names the files that came in or went out, until the
  user closes it, ticks a box or commits. While it stands, Commit asks once more in place, as Delete does in the Notes list: the first
  press turns it into "Commit 3 files?", the second commits.
- The list carries a stamp of the index (its entries and their blobs), and Commit sends back the one of the list shown. When the index is
  another one by then, which is the moment before the list follows, nothing is committed, the list is read again, and the line above appears.

**When the list is read.** When the section opens, when the panel gets the focus, on Refresh, after every action of the panel, when the index
changes, and when an agent finishes a turn. An edit saved in between, outside of git, shows at the next of these: git has no event
for it, and watching a whole worktree costs a watcher per folder.

## Left to the builder

- `git status --porcelain=v2 -z` with untracked files listed one by one and `--no-optional-locks`, so that reading never writes the index the
  watcher now follows. Paths go to `git add` and `git restore --staged` literally, by a file list on stdin; before the first commit of
  a repository, `git rm --cached` takes a file out. The commit's message goes by stdin with `-F -`.
- At most 2,000 rows; more say "and N more", and "All files" still takes them all.
- The commands join `docs/git-safety.md`, one row each, with tests on temporary repositories: dash, rename, deletion, new file,
  conflict, first commit, changed index, refused hook, paths with special characters.
- Labels in English and Russian, the README. The sections' digits follow the column: `2` is Changes, and Commits, Files and Details are `3` to `5` (the user, 2026-12-28).

## As built

- The section takes the largest share of the height at first (weight 3), as the form needs about 150 px; without changes it is one line tall and
  leaves its height to the other open sections; with none of them open it fills the column, so that the last header stays at the bottom.
- A repository inside this one (`? dir/` in git's status: an agent's worktree) is neither listed nor taken by "All files": git would add a link to its commit.
- A file taken out of the index with `git rm --cached` and still on the disk is one row with a dash.
- The commit is refused while a rebase is stopped, as every action of the panel that moves HEAD; it ends a merge, a cherry-pick or a revert.
- In a review the section starts folded, as Branches, Commits and Details do.
- The Diff tab on an uncommitted file keeps its place in the plugin's storage like any other; when the file is committed or changed back, the tab
  shows the next one of the list.
- A third case of other writers, found in review: git reads the index again after `pre-commit`, so a file staged while the hooks run goes into the commit past
  both guards. It cannot be told from what a hook means to add (a formatter's `git add`), so the commit stands, and the banner names the files that were not in the list.
- Files go in and out of the index with `git update-index`, one path each: `git add` and `git restore`, as planned, take a path with all that lies below it.
- While a commit runs its text is locked, and the index it empties is not called another hand's; the worker tells every frame when it is through.

## Notes on uncommitted files

Asked for on 2026-12-28: "in the Changes section one can make notes too, even when the review mode is off". Until then the design had notes off there, as a note
was tied to a commit.

- **What a note is about.** The version of the file shown, stored as a git blob when the tab reads it (`git hash-object -w`), and the HEAD of the time. The
  threads are placed with the code reviews use (`reviewThreads`), over the uncommitted files in place of the branch's. Declined: a snapshot commit of the
  whole working copy for each reading, which would write every new file, however large.
- **Where it shows.** In the Diff tab of an uncommitted file, whatever the review mode says: threads of the branch that have their place in the file, those of
  committed code too. One whose lines changed goes to Outdated. When the code is committed, Changes lets the note go and the review of the branch has it; a review
  does not call a note outdated while its code is not committed.
- **While writing.** The file is not read again until the editor closes. A note on a version the file has left meanwhile is saved and carried.
- **The agent** reads "not committed yet" in place of the commit, or, for lines changed since, the command that prints the version the note is about.
- **Limits.** No notes on files over 5 MiB, links and submodules, nor before the first commit. A version that is never committed can be cleaned up by git after two weeks.
