// The Changes section as logic: the commit's message, the state of a checkbox, and what another hand did to the index. No DOM.
import { GONE } from '../shared/changes.ts'
import type { ChangedFile } from '../shared/protocol.ts'

/** The message of a commit: the title, an empty line, the description. */
export function commitMessage(title: string, body: string): string {
  const text = body.replace(/^\s*\n/, '').trimEnd()
  return text ? `${title.trim()}\n\n${text}\n` : `${title.trim()}\n`
}

/** The checkbox of a file or of all of them; a file with a conflict has none and does not count. */
export function boxOf(files: Pick<ChangedFile, 'staged'>[]): 'on' | 'part' | 'off' {
  const counted = files.filter((file) => file.staged !== 'conflict')
  if (counted.length && counted.every((file) => file.staged === 'all')) return 'on'
  return counted.some((file) => file.staged !== 'none') ? 'part' : 'off'
}

/** What the index holds, by path: a rename is a file that came and one that went, as it was before git saw the two as one. */
export type Index = Map<string, string>
export const indexOf = (files: ChangedFile[]): Index => new Map(files.flatMap((file) => (file.index === undefined ? [] : [[file.path, file.index], ...(file.oldPath && file.status !== 'C' ? [[file.oldPath, GONE] as [string, string]] : [])])))

/** The index the user knows after ticking `paths` (null: all files) on a list that showed `shown`, when `now` is what came of it. */
export function known(shown: Index, now: Index, paths: string[] | null): Index {
  if (!paths) return now
  const next = new Map(shown)
  for (const path of paths) {
    const held = now.get(path)
    if (held === undefined) next.delete(path)
    else next.set(path, held)
  }
  return next
}

export interface IndexMoves {
  came: string[]
  went: string[]
  /** In the index before and now, with another content. */
  changed: string[]
}

/** How the index `now` differs from the one the user knows; null when it does not. */
export function indexMoves(before: Index, now: Index): IndexMoves | null {
  const came = [...now.keys()].filter((path) => !before.has(path))
  const went = [...before.keys()].filter((path) => !now.has(path))
  const changed = [...now.keys()].filter((path) => before.has(path) && before.get(path) !== now.get(path))
  return came.length || went.length || changed.length ? { came, went, changed } : null
}
