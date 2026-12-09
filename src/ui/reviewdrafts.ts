import { MAX_DRAFTS } from '../shared/notes.ts'
import type { NoteAnchor, NoteImage } from '../shared/protocol.ts'

/** The 0.8 editor record. A newly assigned draft also remembers its review branch. */
export interface ReviewDraft {
  key: string
  branch?: string
  anchor: NoteAnchor
  of?: { id: string; message?: string }
  text: string
  start: string
  images: NoteImage[]
  /** The commit it was typed on: the review view's `to`, or HEAD in the whole branch. */
  version?: string
}

export function readDrafts(root: string): ReviewDraft[] {
  const list = JSON.parse(localStorage.getItem(`git-log.drafts.${root}`) ?? '[]')
  if (!Array.isArray(list) || !list.every(d => typeof d?.key === 'string' && typeof d.text === 'string' && typeof d.start === 'string' && d.anchor?.start && d.anchor?.end && Array.isArray(d.images))) throw Error('Invalid draft storage')
  return list
}

/** Updating an existing slot is always allowed. A new slot at capacity leaves all older records untouched. */
export function writeDraft(root: string, key: string, draft: ReviewDraft | null): ReviewDraft[] | null {
  try {
    const kept = readDrafts(root).filter(d => d.key !== key)
    if (draft && kept.length >= MAX_DRAFTS) return null
    if (draft) kept.push(draft)
    const storageKey = `git-log.drafts.${root}`
    if (kept.length) localStorage.setItem(storageKey, JSON.stringify(kept))
    else localStorage.removeItem(storageKey)
    return kept
  } catch {
    return null
  }
}
