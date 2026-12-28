// Thin typed wrapper over the frame's `window.orca` (no Node, no network in a frame).
import type {
  ActionGuard,
  ActionRequest,
  ActionResult,
  BackupDelete,
  BranchAction,
  BranchActionResult,
  ChangesResult,
  CheckResult,
  CommitDetails,
  DiffTabState,
  FileChange,
  FileDiff,
  HeadReview,
  ReviewPage,
  LogFilter,
  LogPage,
  NoteAnchor,
  NoteDraft,
  NoteImage,
  NotePlace,
  NoteResult,
  PatchResult,
  PushPlan,
  PushRequest,
  PushResult,
  RefsResult,
  RepoResult,
  RevealResult,
  ResetCheck,
  ReviewNote,
  ReviewView,
  RewriteKind,
  SelectionFile,
  SessionAgent,
  SessionTarget
} from '../shared/protocol.ts'
import { draftCoordinates } from '../shared/notes.ts'
import { fromWire } from '../shared/diffwire.ts'

interface Disposable {
  dispose(): void
}

interface FrameOrca {
  plugin: {
    request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<any>
    on(event: string, handler: (payload: any) => void): Disposable
  }
  on(event: string, handler: (payload: any) => void): Disposable
  locale: string
  settings: {
    get(): Promise<Record<string, unknown>>
    set(key: string, value: unknown): Promise<void>
    onDidChange(listener: (change: { key: string }) => void): Disposable
  }
  host: { has(method: string): boolean; call(method: string, params?: unknown): Promise<any> }
  document?: { get(): Promise<{ content: { kind: string; text?: string } }> }
  /** Desktop frames only; needs a click or key press in the frame. */
  shell?: { openExternal(url: string): Promise<unknown> }
}

export const orca = (globalThis as unknown as { orca: FrameOrca }).orca

// The most Orca waits for a frame's request (it clamps a longer timeoutMs); git may still be running after it.
const LONG = { timeoutMs: 120_000 }

/** Whether `error` is Orca giving up on a request the worker may still be running. */
export const timedOut = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'timeout'

// Every request carries the frame language so the worker answers in it. Orca takes the input as z.json(), which refuses an
// undefined value at any depth ("input: Invalid input"); a JSON round trip drops those keys.
const call = (name: string, input: object, options?: { timeoutMs?: number }): Promise<any> =>
  orca.plugin.request(name, JSON.parse(JSON.stringify({ ...input, locale: orca.locale })), options)

/** `items` cut into lists that each fit in one request beside `params`: Orca takes 64 KiB, its own envelope included. One item always fits. */
function batches<T>(params: object, items: T[]): T[][] {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length + 1
  const lists: T[][] = []
  let room = 0
  for (const item of items) {
    const size = bytes(item)
    if (!lists.length || size > room) {
      lists.push([])
      room = 60_000 - bytes(params)
    }
    lists[lists.length - 1].push(item)
    room -= size
  }
  return lists
}

export const api = {
  resolve: (root?: string, workspaceId?: string): Promise<RepoResult> =>
    call('repo.resolve', root ? { root } : workspaceId ? { workspaceId } : {}),
  revealTake: (): Promise<RevealResult | null> => call('reveal.take', {}),
  refs: (root: string): Promise<RefsResult> => call('repo.refs', { root }),
  watch: (root: string): Promise<{ ok: boolean }> => call('repo.watch', { root }),
  page: (root: string, filter: LogFilter, skip: number, limit?: number): Promise<LogPage> =>
    call('log.page', { root, filter, skip, ...(limit ? { limit } : {}) }, LONG),
  selectionDepth: (root: string, filter: LogFilter, skip: number, hashes: string[]): Promise<number> =>
    call('log.selectionDepth', { root, filter, skip, hashes }, LONG),
  details: (root: string, hash: string): Promise<CommitDetails> => call('commit.details', { root, hash }),
  diff: (root: string, hash: string, file: FileChange, wholeFile: boolean): Promise<FileDiff> =>
    call('file.diff', { root, hash, path: file.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}), wholeFile }, LONG).then(fromWire),
  reviewMode: (root: string, active?: boolean): Promise<{ active: boolean }> => call('review.mode', { root, active }, LONG),
  /** With `view`, the files are the view's; the answer says `gone` and holds the whole branch when the view left it. */
  reviewSnapshot: async (root: string, view?: ReviewView): Promise<HeadReview> => {
    const { next, ...snapshot }: ReviewPage = await call('review.snapshot', { root, view }, LONG)
    let cursor = next
    while (cursor) {
      const page: ReviewPage = await call('review.snapshot', { root, cursor }, LONG)
      snapshot.hashes.push(...page.hashes)
      snapshot.files.push(...page.files)
      cursor = page.next
    }
    return snapshot
  },
  openReviewDiff: (root: string, file?: SelectionFile, note?: string, branch?: string, view?: ReviewView): Promise<{ ok: boolean; reason?: string }> =>
    call('review.diffOpen', { root, path: file?.path, from: file?.from, to: file?.to, note, branch, view }, LONG),
  /** `view`: null, the whole branch; absent, the view the tab already has (a tab asking to be built anew). */
  refreshReviewDiff: (root: string, snapshot?: HeadReview, view?: ReviewView | null): Promise<{ ok: boolean; reason?: string }> =>
    call('review.diffRefresh', { root, head: snapshot?.head, from: snapshot?.from, branch: snapshot?.branch, view }, LONG),
  /** Opens the Diff tab on thread `id` in the whole branch; the panel leaves its view on the `review.view` event. */
  reviewWhole: (root: string, id: string): Promise<{ ok: boolean; reason?: string }> => call('review.whole', { root, id }, LONG),
  selectionFiles: (root: string, hashes: string[]): Promise<SelectionFile[]> => call('selection.files', { root, hashes }, LONG),
  rangeDiff: (root: string, file: SelectionFile, wholeFile: boolean): Promise<FileDiff> =>
    call('range.diff', { root, from: file.from, to: file.to, path: file.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}), wholeFile }, LONG).then(fromWire),
  patch: (root: string, hashes: string[], path?: string, overwrite = false): Promise<PatchResult> =>
    call('patch.create', { root, hashes, ...(path ? { path, overwrite } : {}) }, LONG),
  check: (root: string, kind: RewriteKind, hashes: string[]): Promise<CheckResult> =>
    call('action.check', { root, kind, hashes }, LONG),
  branch: (root: string, action: BranchAction, guard: ActionGuard, id: string): Promise<BranchActionResult> =>
    call('branch.run', { root, action, ...guard, id }, LONG),
  branchCheck: (root: string, name: string): Promise<{ pushed: string[] }> => call('branch.check', { root, name }, LONG),
  run: (root: string, action: ActionRequest, guard: ActionGuard, id: string): Promise<ActionResult> => call('action.run', { root, action, ...guard, id }, LONG),
  deleteBackup: (root: string, action: BackupDelete, id: string): Promise<ActionResult> => call('backup.delete', { root, action, id }, LONG),
  backupCheck: (root: string, kind: 'branch' | 'tag', name: string): Promise<{ ok: true } | { ok: false; reason: string }> =>
    call('backup.check', { root, kind, name }),
  resetCheck: (root: string, target: string): Promise<ResetCheck> => call('reset.check', { root, target }, LONG),
  changes: (root: string): Promise<ChangesResult> => call('changes.list', { root }, LONG),
  /** Per uncommitted file with threads not resolved, how many. */
  changesNotes: (root: string): Promise<Record<string, number>> => call('changes.notes', { root }, LONG),
  /** A folder of many files goes in several requests, one after another: the first refusal ends it. */
  async changesStage(root: string, paths: string[] | null, on: boolean): Promise<{ ok: boolean; message: string; changes?: ChangesResult }> {
    const stage = (paths: string[] | null): Promise<{ ok: boolean; message: string; changes?: ChangesResult }> => call('changes.stage', { root, paths, on }, LONG)
    if (!paths) return stage(null)
    const [first, ...rest] = batches({ root, on }, paths)
    let result = await stage(first)
    for (const batch of rest) if (result.ok) result = await stage(batch)
    return result
  },
  changesCommit: (root: string, message: string, stamp: string, id: string): Promise<ActionResult & { moved?: true }> => call('changes.commit', { root, message, stamp, id }, LONG),
  changesOpen: (root: string, path: string, folders: boolean): Promise<{ ok: boolean; reason?: string }> => call('changes.open', { root, path, folders }, LONG),
  fetch: (root: string, id: string): Promise<ActionResult> => call('repo.fetch', { root, id }, LONG),
  pushCheck: (root: string): Promise<{ ok: true; plan: PushPlan } | { ok: false; reason: string }> => call('push.check', { root }, LONG),
  push: (root: string, push: PushRequest, id: string): Promise<PushResult> => call('push.run', { root, push, id }, LONG),
  /** `note`: the id of a note the tab scrolls to once it shows the file. */
  openDiff: (root: string, hashes: string[], file: SelectionFile, note?: string): Promise<{ ok: boolean; reason?: string }> =>
    call('diff.open', { root, hashes, path: file.path, to: file.to, note }),
  openWorkingFile: (root: string, path: string): Promise<{ ok: true } | { ok: false; reason: string }> =>
    call('diff.openFile', { root, path }),
  focusDiff: (root: string): Promise<{ ok: boolean; reason?: string }> => call('diff.focus', { root }),
  diffState: (root: string): Promise<DiffTabState | null> => call('diff.state', { root }),
  diffIndex: (root: string, index: number, open?: string, path?: string): Promise<{ ok: boolean }> => call('diff.index', { root, index, open, path }),
  /** git compares the notes with HEAD for it: in a large repository that takes longer than Orca's default 30 s. */
  reviewNotes: (root: string, branch: string, head: string, view?: ReviewView): Promise<{ notes: ReviewNote[]; legacy: ReviewNote[]; warning?: string }> => call('notes.review', { root, branch, head, view }, LONG),
  noteInclude: (root: string, id: string, branch: string, head: string): Promise<NoteResult> => call('notes.include', { root, id, branch, head }),
  /** `version`: the commit a draft was typed on; a view older than it does not show it. */
  async placeDrafts(root: string, branch: string, head: string, anchors: { anchor: Omit<NoteAnchor, 'quote'>; branch?: string; version?: string }[], view?: ReviewView): Promise<{ branch?: string; at?: Omit<NoteAnchor, 'quote'>; path?: string }[]> {
    const params = { root, branch, head, view }
    const clean = anchors.map((d) => ({ anchor: draftCoordinates(d.anchor), branch: d.branch, version: d.version }))
    return (await Promise.all(batches(params, clean).map(anchors => call('drafts.place', { ...params, anchors }, LONG)))).flat()
  },
  draftPaths: (root: string, branch: string, paths?: string[], images?: string[]): Promise<string[]> => call('drafts.paths', { root, branch, paths, images }),
  notes: (root: string): Promise<{ notes: ReviewNote[]; warning?: string }> => call('notes.list', { root }, LONG),
  /** Opens the Diff tab on the commit whose own diff shows the note `id`; git searches the history for it. */
  notesOpen: (root: string, id: string): Promise<{ ok: boolean; reason?: string }> => call('notes.open', { root, id }, LONG),
  /** Per file, the notes of other versions of it carried to it and the outdated ones; at most 100 files. git compares blobs for it. */
  notesPlace: (root: string, files: SelectionFile[]): Promise<{ places: NotePlace[][] }> => call('notes.place', { root, files }, LONG),
  noteAdd: (root: string, draft: NoteDraft, branch: string, head: string, view?: ReviewView): Promise<NoteResult> => call('notes.add', { root, draft, branch, head, view }),
  noteReply: (root: string, id: string, body: string, images?: NoteImage[]): Promise<NoteResult> => call('notes.reply', { root, id, body, images }),
  noteEdit: (root: string, id: string, message: string, body: string): Promise<NoteResult> => call('notes.edit', { root, id, message, body }),
  noteResend: (root: string, id: string): Promise<NoteResult> => call('notes.resend', { root, id }),
  noteRemove: (root: string, id: string, message: string): Promise<NoteResult> => call('notes.remove', { root, id, message }),
  noteResolve: (root: string, id: string, resolved: boolean): Promise<NoteResult> => call('notes.resolve', { root, id, resolved }),
  notesDelete: (root: string, ids: string[], branch: string, head: string): Promise<{ ok: boolean; reason?: string }> => call('notes.delete', { root, ids, branch, head }),
  notesAgent: (root: string): Promise<{ agent: string | null }> => call('notes.agent', { root }),
  notesSessionAgents: (root: string): Promise<{ cli: boolean; agents: SessionAgent[] }> => call('notes.sessionAgents', { root }),
  notesSend: (root: string, ids: string[], branch: string, head: string, agent?: string, outdated?: boolean, target?: SessionTarget, working?: boolean): Promise<{ ok: true; review: string; to: 'same' | 'new' | 'session' } | { ok: false; reason: string }> =>
    call('notes.send', { root, ids, branch, head, agent, outdated, target, working }, LONG),
  skills: (root: string): Promise<{ skills: string[] }> => call('skills.list', { root }),
  skillsSet: (root: string, skills: string[]): Promise<{ ok: true; skills: string[] } | { ok: false; reason: string }> => call('skills.set', { root, skills }),
  skillsBrowse: (root: string, dir: string): Promise<{ dirs: string[]; files: string[] }> => call('skills.browse', { root, dir }),
  cliBrowse: (root: string, dir: string): Promise<{ dirs: string[]; files: string[] }> => call('cli.browse', { root, dir }),
  cliSet: (root: string, path: string): Promise<{ ok: true } | { ok: false; reason: string }> => call('cli.set', { root, path }),
  imagesPut: (root: string, upload: string, index: number, last: boolean, data: string, name: string): Promise<{ ok: true; image?: NoteImage } | { ok: false; reason: string }> =>
    call('images.put', { root, upload, index, last, data, name }),
  imagesAttach: (root: string, path: string): Promise<{ ok: true; image: NoteImage } | { ok: false; reason: string }> => call('images.attach', { root, path }),
  imagesBrowse: (root: string, dir: string): Promise<{ dirs: string[]; files: string[] }> => call('images.browse', { root, dir }),
  imagesGet: (root: string, id: string, offset: number): Promise<{ data: string; total: number }> => call('images.get', { root, id, offset })
}

export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String((error as Error).message)
  return String(error)
}

/** Copies through a selection: frames refuse navigator.clipboard. Call it from a click or key press. */
export function copyText(text: string): boolean {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
  const focused = document.activeElement as HTMLElement | null
  document.body.append(area)
  area.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  area.remove()
  focused?.focus({ preventScroll: true })
  return copied
}
