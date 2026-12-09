// The log and the Diff tab use the absolute git worktree root. Linked worktrees have distinct roots.
import type { LogFilter, ReviewView } from '../shared/protocol.ts'

export type FileSearch = Pick<LogFilter, 'text' | 'regex' | 'matchCase'>

export interface PanelView {
  filter: LogFilter
  fileSearch?: FileSearch
  hashes: string[]
  cursor: string | null
  anchor: string | null
  /** Number of rows through the deepest selected commit, to get back to it in larger pages. */
  depth: number
  file: string | null
  scroll?: number
  closedFolders?: string[]
  /** The commit or run a review shows; absent: the whole branch. */
  view?: ReviewView
}

const key = (root: string, branch?: string) => branch === undefined ? 'git-log.view.' + root : 'git-log.review-view.' + JSON.stringify([root, branch])
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string' && s.length > 0) : []

export function readView(root: string, branch?: string): PanelView | null {
  try {
    const view = JSON.parse(localStorage.getItem(key(root, branch)) ?? 'null')
    if (!view || !Array.isArray(view.hashes) || !view.filter || typeof view.filter !== 'object' || Array.isArray(view.filter)) return null
    const filter: LogFilter = {}
    for (const name of ['branches', 'users', 'paths'] as const) {
      const values = strings(view.filter[name])
      if (values.length) filter[name] = values
    }
    if (view.filter.regex === true) filter.regex = true
    if (view.filter.matchCase === true) filter.matchCase = true
    if (typeof view.filter.text === 'string') filter.text = view.filter.text
    if (Number.isFinite(view.filter.since)) filter.since = view.filter.since
    if (Number.isFinite(view.filter.until)) filter.until = view.filter.until
    return {
      filter,
      fileSearch: {
        text: typeof view.fileSearch?.text === 'string' ? view.fileSearch.text : undefined,
        regex: view.fileSearch?.regex === true,
        matchCase: view.fileSearch?.matchCase === true
      },
      hashes: [...new Set<string>(view.hashes.filter(hash))],
      cursor: hash(view.cursor) ? view.cursor : null,
      anchor: hash(view.anchor) ? view.anchor : null,
      depth: Number.isSafeInteger(view.depth) && view.depth > 0 ? view.depth : 0,
      file: typeof view.file === 'string' ? view.file : null,
      scroll: Number.isFinite(view.scroll) && view.scroll > 0 ? view.scroll : 0,
      closedFolders: strings(view.closedFolders),
      ...(hash(view.view?.from) && hash(view.view?.to) ? { view: { from: view.view.from, to: view.view.to } } : {})
    }
  } catch {
    return null
  }
}

export function writeView(root: string, view: PanelView, branch?: string): void {
  try {
    localStorage.setItem(key(root, branch), JSON.stringify(view))
  } catch {
    // The panel still works in memory if the browser refuses storage.
  }
}
