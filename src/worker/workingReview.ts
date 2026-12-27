// Review notes on uncommitted files: the same threads as in a review, placed on the working copy. They need no review mode and
// no base branch; once their version is committed, the review of the branch shows them.
import { WORKTREE } from '../shared/changes.ts'
import type { ReviewNote, SelectionFile } from '../shared/protocol.ts'
import { t } from '../shared/i18n.ts'
import { status } from './changes.ts'
import type { Git } from './git.ts'
import { outdatedAtHead, reviewThreads, type Hunk } from './notePlace.ts'
import { storeBlobs } from './selection.ts'

export interface WorkingReview { branch: string; head: string; from: string; hashes: string[]; files: SelectionFile[] }

/** The current branch as notes name it: a detached HEAD by its commit. */
export async function branchName(git: Git, head: string): Promise<string> {
  const named = await git.run(['symbolic-ref', '-q', 'HEAD'])
  return named.ok ? named.stdout.trim().replace(/^refs\/heads\//, '') : `HEAD@${head}`
}

/** The uncommitted files that `notes` name, each side with its blob; only those, as the working copy's blobs are written for it. */
export async function workingReview(git: Git, notes: Pick<ReviewNote, 'path'>[] = []): Promise<WorkingReview> {
  const { head, files } = await status(git)
  if (!head) throw new Error(t('reviewNoHead'))
  const named = new Set(notes.map((note) => note.path))
  const noted = files.filter((file) => named.has(file.path) || (file.oldPath !== undefined && named.has(file.oldPath)))
  const blobs = await storeBlobs(git, noted.filter((file) => file.status !== 'D').map((file) => file.path))
  return {
    branch: await branchName(git, head),
    head,
    from: head,
    hashes: [],
    files: noted.map(({ status: letter, path, oldPath, was }): SelectionFile => {
      const oldBlob = was?.split(' ')[1]
      return {
        status: letter === '?' ? 'A' : letter,
        path,
        ...(oldPath ? { oldPath } : {}),
        from: letter === '?' ? null : head,
        to: WORKTREE,
        ...(oldBlob && !/^0+$/.test(oldBlob) ? { oldBlob } : {}),
        ...(blobs.has(path) ? { newBlob: blobs.get(path) } : {})
      }
    })
  }
}

/**
 * The threads of `all` the uncommitted files show: every one of the branch that has its place in them, and of those written on
 * uncommitted code also the ones whose lines have changed since, unless they were committed by now. `held`: the ids a review of
 * the commits must not call outdated, as their code is not committed yet.
 */
export async function workingThreads(git: Git, all: ReviewNote[], cache: Map<string, Hunk[] | null>): Promise<{ review: WorkingReview; notes: ReviewNote[]; held: Set<string> }> {
  const own = all.filter((note) => note.branch)
  const review = await workingReview(git, own)
  const { notes } = await reviewThreads(git, own, review, cache)
  const byId = new Map(own.map((note) => [note.id, note]))
  const changed = (note: ReviewNote) => review.files.some((file) => file.path === note.path || file.oldPath === note.path)
  const lost = notes.filter((note) => note.outdated && note.working)
  const gone = await outdatedAtHead(git, lost.filter((note) => !changed(note)).map((note) => byId.get(note.id)!), cache)
  const shown = notes.filter((note) => !note.outdated || (note.working && (changed(note) || gone.has(note.id))))
  return { review, notes: shown, held: new Set(shown.filter((note) => note.working && (!note.outdated || changed(note))).map((note) => note.id)) }
}
