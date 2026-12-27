# Changes Section Implementation Plan

> **For agentic workers:** executed inline in one session (the user asked for it on 2026-12-27); steps use checkboxes for tracking.

**Goal:** a section of the panel with the uncommitted files, a checkbox each, and a commit form.

**Architecture:** the worker reads `git status`, moves whole files in and out of the index and commits it, each change behind a fresh status.
The section is a module of its own that draws the worker's list. The Diff tab gets a third source besides a selection and the review: the
working copy, rebuilt from the status at every read.

**Tech Stack:** TypeScript run by Orca as is, `orca/testing` on temporary repositories, Chromium pages in `test/`.

**Spec:** `docs/superpowers/specs/2026-12-27-changes-section-design.md`

## Global Constraints

- git 2.31 or newer (`gitTooOld`); every path goes literally, by a NUL list on stdin.
- Reads use `--no-optional-locks`: the watcher follows the index, and a read that writes it would never end.
- At most 2,000 rows; "All files" takes them all.
- Labels in `en` and `ru`; no new dependency; files keep their line endings.

## Review Focus

1. A nested repository or worktree (`? dir/`) must never enter the index through "All files".
2. A file staged for deletion and still on disk (`D ` and `?` for one path) is one row, not two.
3. Paths that start with `-` or `:`, hold `*`, a space, a quote, a newline or Cyrillic, are staged alone.
4. An index changed between the list shown and Commit commits nothing.
5. A repository without a first commit can stage, take back and commit.

## Tasks

### Task 1: the worker's git (`src/worker/changes.ts`, `src/worker/changes.test.ts`)

**Produces** (types in `src/shared/protocol.ts`, `WORKTREE` and `MAX_CHANGES = 2000` in `src/shared/changes.ts`):

```ts
interface ChangedFile extends FileChange { staged: 'all' | 'part' | 'none' | 'conflict'; untracked?: true; index?: string }
interface ChangesResult { head: string | null; files: ChangedFile[]; total: number; staged: number; conflicts: number; stamp: string }
parseStatus(stdout: string): { head: string | null; files: ChangedFile[] }
readChanges(git: Git): Promise<ChangesResult>
stageChanges(git: Git, paths: string[] | null, on: boolean): Promise<void>          // null: all files
commitChanges(git: Git, message: string, stamp: string): Promise<ActionResult & { moved?: true }>
readWorktreeDiff(git: Git, from: string | null, path: string, oldPath?: string, wholeFile?: boolean): Promise<FileDiff>  // in selection.ts; from null: an untracked file
```

- [ ] Tests on temporary repositories: letters and `staged` for on, dash, off, new, deleted, renamed, conflict; the five lines of Review
  Focus; a commit keeps `#` lines and the later edits of a dash file outside; a refusing `pre-commit` hook gives its text; status writes no index.
- [ ] Implement; tests pass; commit.

### Task 2: the worker's requests (`src/worker/main.ts`, `src/worker/watch.ts`, `src/worker/changesTab.test.ts`)

**Produces:** requests `changes.list {root}`, `changes.stage {root, paths, on}`, `changes.commit {root, message, stamp, id}`, `changes.open {root, path}`;
event `changes.changed {root}`; `DiffTabState.working?: true`; `diff.current` carries `working?: true`.

- [ ] Tests: open shows the file against the working copy and survives a new worker; ← / → and a file gone from the list; `diff.open` leaves the
  working copy; an index of this worktree posts `changes.changed` and not `repo.changed`, another worktree's index posts nothing.
- [ ] Implement; tests pass; commit.

### Task 3: the section (`src/ui/changes.ts`, `src/ui/changesmodel.ts`, `sections.ts`, `keys.ts`, `panelkeys.ts`, `app.ts`, `diff.ts`, `diff-app.ts`, `i18n.ts`, `styles.css`)

**Produces:** `mountChanges(section: Section, host: ChangesHost): { load(): void; current(path: string | null): void; target(): HTMLElement | null }`;
`commitMessage(title, body)`, `indexMoves(before, after): { came, went, changed }`, `boxOf(files)` in the model.

- [ ] Model tests; a page test `test/changes.js`: ticks, dash, "All files", the line about another hand and the second press, the kept text, a refusal
  under the form, a click that opens the diff.
- [ ] Implement; tests pass; pictures in both themes at 380 px; commit.

### Task 4: documents and a live look

- [ ] README, `docs/git-safety.md` (one row per command), the spec's status; merge into `main`.
- [ ] `orca plugin dev request` for the read-only `changes.list`, and `orca plugin shot` of the panel.
