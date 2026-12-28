import { randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { pickLocale, setLocale, t } from '../shared/i18n.ts'
import type { ActionResult, DiffTabState, HeadReview, NoteImage, NoteResult, RepoResult, RevealResult, ReviewNote, ReviewView, SelectionFile, SessionAgent, SessionTarget, ViewRange } from '../shared/protocol.ts'
import { draftCoordinates, MAX_DRAFTS, MAX_IMAGES, neverSent, noteFileIndex, PLACE_FILES, stateOf, unsentOf, waitingFor } from '../shared/notes.ts'
import { answerImages, attachImage, checkImages, dropImages, putImage, readImage, sweepImages } from './images.ts'
import { checkRewrite, runAction } from './actions.ts'
import { checkBackup, checkReset, deleteBackup, realFile, runGuarded } from './backup.ts'
import { checkRebaseOnto, fetchAll, runBranchAction } from './branchActions.ts'
import { DIFF_ANCHOR, fitWindow, workspaceFor } from './diffTab.ts'
import { buildFileTree, orderedFiles } from '../shared/filetree.ts'
import { toWire } from '../shared/diffwire.ts'
import { WORKTREE } from '../shared/changes.ts'
import { createGit, GitError, type Git } from './git.ts'
import { readDetails, readLogPage, readRefs, selectionDepth } from './log.ts'
import { resolveRepo, toplevel } from './repo.ts'
import { takeReveal } from './reveal.ts'
import { readHeadReview as currentReview, readReviewView, reviewFilesBetween, reviewPage } from './headReview.ts'
import { readFileDiff } from './diff.ts'
import { emptyTree, readRangeDiff, readSelectionFiles, readWorktreeDiff } from './selection.ts'
import { commitChanges, readChanges, stageChanges } from './changes.ts'
import { branchName, workingReview, workingThreads } from './workingReview.ts'
import { findNoteCommit } from './noteCommit.ts'
import { changedBy, isAncestor, outdatedAtHead, placeNotes, reviewThreads, reviewAnchor, legacyOwner, setPlaceLog, type Hunk } from './notePlace.ts'
import { addNote, agentKey, checkDraft, includeNote, deleteNotes, diffKey, editMessage, fitList, listNotes, markSent, markUnsent, pendingRoots, removeMessage, replyNote, resendNote, resolveNote, setAnswers, setNotesLog } from './notes.ts'
import { chatMessage, guidePath, MAX_CHAT_TEXT, notesFile, promptRefusal, readAnswers, removeReview, reviewPaths, reviewPrompt, writeReview } from './review.ts'
import { reviewGuide } from './reviewGuide.ts'
import { browseSkills, checkSkills, listSkills, saveSkills, skillPathAbs, skillsForReview } from './skills.ts'
import { createPatch } from './patch.ts'
import { checkPush, runPush } from './push.ts'
import { gitTooOld } from './rebase.ts'
import { AGENT_KIND, chatSendRefusal, CHAT_ID, listChats, oneLine, orcaCliPath, sendToChat } from './orcaCli.ts'
import { watchRepo, type RepoWatcher } from './watch.ts'

let orcaApi: OrcaWorkerApi
const repos = new Map<string, Git>()
const watchers = new Map<string, Promise<RepoWatcher | null>>()
/** The root each panel (by its id) watches: one that shows another repository lets the old watcher go. */
const watchedBy = new Map<string, string>()
/** What the Diff tab shows, and the selection its files were built from (kept in the storage, not sent). */
type DiffKept = DiffTabState & { hashes: string[] }
/** What each repository's Diff tab shows; the tab reads it when it starts and on `diff.show`. */
const diffStates = new Map<string, DiffKept>()
const reviewPages = new Map<string, { id: string; snapshot: HeadReview }>()
interface ReviewTarget {
  path?: string
  historical?: string
  historicalFrom?: string
  reveal?: string
  list?: true
  /** A view of the branch; a historical target shows its own commits instead. A literal type: it is stored as JSON. */
  view?: { from: string; to: string }
}
interface SavedReviewTarget extends ReviewTarget {
  branch: string
  head: string
  from: string
  open: string
}
/** `folders`: the panel showed the files in their folders, and the tab goes through them in that order. */
interface WorkingTarget { path: string; index: number; open: string; folders?: true }
/** The uncommitted file the Diff tab shows, until another opening: null, none; absent, not read from the storage yet. */
const workingTabs = new Map<string, WorkingTarget | null>()
const workingKey = (root: string) => 'working:' + diffKey(root)
const reviewTabs = new Map<string, { state: DiffTabState; target: SavedReviewTarget }>()
const reviewJobs = new Map<string, Promise<unknown>>()

// A background refresh, a click and a mode change can reach the worker together. Publish them in request order.
function inDiffOrder<T>(root: string, work: () => Promise<T>): Promise<T> {
  const running = (reviewJobs.get(root) ?? Promise.resolve()).then(work, work)
  reviewJobs.set(root, running)
  const clear = () => { if (reviewJobs.get(root) === running) reviewJobs.delete(root) }
  void running.then(clear, clear)
  return running
}

const isReviewMode = async (root: unknown) => typeof root === 'string' && await orcaApi.storage.get('mode:' + diffKey(root)) === true
const reviewTabKey = (root: string, branch: string) => 'review:' + diffKey(root + '\0' + branch)

/** Roots with a request running that changes the repository. */
const changing = new Set<string>()
/** Roots with a `notes.send` running: a second one at once would start a second agent. */
const sending = new Set<string>()
/** The hunks between two blobs, by `<from>:<to>`: a blob never changes, so they are kept for every repository and request. */
const blobPairs = new Map<string, Hunk[] | null>()

/**
 * Runs `change` on `root` (as `gitFor` accepted it) unless another change to it is running: that one is refused, not
 * queued. The result is also posted as `action.done` with the request's `id`, for a panel that stopped waiting (Orca
 * gives up after 120 s).
 */
async function exclusive<T extends ActionResult>(root: string, id: unknown, change: () => Promise<T>): Promise<T | ActionResult> {
  if (changing.has(root)) return { ok: false, message: t('repoBusy') }
  changing.add(root)
  let result: T | ActionResult
  try {
    result = await change()
  } catch (error) {
    result = { ok: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    changing.delete(root)
  }
  orcaApi.panels.post('action.done', { root, id: typeof id === 'string' ? id : '', result })
  return result
}

async function setting<T>(key: string, fallback: T): Promise<T> {
  try {
    const value = await orcaApi.settings.get(key)
    return (value ?? fallback) as T
  } catch {
    return fallback
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const gitPath = () => setting('gitPath', 'git').then((path) => (typeof path === 'string' && path.trim()) || 'git')

/**
 * Actions on the current branch, and those that move HEAD elsewhere (a checkout, a new branch checked out): a frame
 * must send the HEAD their confirmation showed (`expectHead`).
 */
const ON_HEAD = new Set(['cherryPick', 'revert', 'reset', 'undo', 'squash', 'fixup', 'drop', 'reword', 'rebase', 'merge', 'rebaseOnto', 'checkout'])
const onHead = (action: any) => ON_HEAD.has(action?.kind) || (action?.kind === 'branch' && action?.checkout === true)

/** A git runner for a root a panel sends back; only roots this worker resolved are accepted. */
async function gitFor(root: unknown): Promise<Git> {
  if (typeof root !== 'string' || !root) throw new Error(t('missingRepo'))
  const known = repos.get(root)
  if (known) return known
  const path = await gitPath()
  if (resolve(root) !== root || (await toplevel(root, path)) !== root) throw new Error(t('notGitRepo', { name: root }))
  const git = createGit(root, path)
  repos.set(root, git)
  return git
}

/** Adds `pattern` to the repository's info/exclude so the anchor never shows as untracked. */
async function exclude(git: Git, root: string, pattern: string): Promise<void> {
  const file = resolve(root, (await git.out(['rev-parse', '--git-path', 'info/exclude'])).trim())
  const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (current.split(/\r?\n/).includes(pattern)) return
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`)
}

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants

/** Whether `anchor` is the file this plugin wrote for `root`. Never follows a link or waits on a FIFO. */
function isOurAnchor(anchor: string, root: string): boolean {
  let fd: number
  try {
    fd = openSync(anchor, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch {
    return false
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 4096) return false
    const bytes = new Uint8Array(stat.size)
    const read = readSync(fd, bytes, 0, bytes.length, 0)
    return JSON.parse(new TextDecoder().decode(bytes.subarray(0, read)))?.root === root
  } catch {
    return false
  } finally {
    closeSync(fd)
  }
}

/**
 * Creates the Diff tab's anchor, or accepts the one this plugin already wrote for `root` as it is.
 * Otherwise returns why not; anything else under that name is left alone.
 */
function claimAnchor(anchor: string, root: string, text: string): string | null {
  let fd: number
  try {
    // wx never follows a symlink, even a dangling one, and never replaces a file.
    fd = openSync(anchor, 'wx')
  } catch (error: any) {
    if (error?.code === 'EEXIST') return isOurAnchor(anchor, root) ? null : t('diffAnchorTaken', { path: anchor })
    return t('diffAnchorFailed', { path: anchor, code: error?.code ?? String(error) })
  }
  let failure: any = null
  try {
    writeFileSync(fd, text)
  } catch (error) {
    failure = error
  } finally {
    closeSync(fd)
  }
  if (!failure) return null
  // Only the file this call created: a half-written one would be refused as not ours on every later click.
  try {
    unlinkSync(anchor)
  } catch {
    // Already gone.
  }
  return t('diffAnchorFailed', { path: anchor, code: failure?.code ?? String(failure) })
}

/** What `editor.open` needs to show the Diff tab of the workspace that holds `root`, or why it cannot. */
async function diffTab(root: string): Promise<{ workspaceId: string; path: string } | { reason: string }> {
  const git = await gitFor(root)
  const workspace = await workspaceFor(orcaApi, root, await gitPath())
  if (!workspace) return { reason: t('diffNoWorkspace') }
  const anchor = join(workspace.path, DIFF_ANCHOR)
  const refused = claimAnchor(anchor, root, `${JSON.stringify({ root, workspaceId: workspace.id }, null, 2)}\n`)
  if (refused) return { reason: refused }
  await exclude(git, root, DIFF_ANCHOR)
  return { workspaceId: workspace.id, path: DIFF_ANCHOR }
}

/**
 * Opens the Diff tab on the file `path` changed by commit `to` in the selection `hashes`. The worker lists the files itself:
 * a frame message is capped at 65 KiB, too little for a large selection's list.
 */
async function openDiff(input: any): Promise<{ ok: boolean; reason?: string }> {
  const { root, hashes, path, to, note } = input ?? {}
  if (typeof path !== 'string' || typeof to !== 'string') return { ok: false, reason: t('diffInvalid') }
  const files = orderedFiles(buildFileTree(await readSelectionFiles(await gitFor(root), hashes)))
  const index = files.findIndex((file) => file.path === path && file.to === to)
  if (index < 0) return { ok: false, reason: t('diffInvalid') }
  return showDiff(root, hashes, files, index, typeof note === 'string' && /^[0-9a-f]{12}$/.test(note) ? note : undefined)
}

/**
 * Shows `files`, built from the commits `hashes`, in the Diff tab of `root` on the one at `index`; `reveal` is the note the
 * tab scrolls to once.
 */
async function showDiff(root: string, hashes: string[], files: SelectionFile[], index: number, reveal?: string): Promise<{ ok: boolean; reason?: string }> {
  const tab = await diffTab(root)
  if ('reason' in tab) return { ok: false, reason: tab.reason }
  // A response to a frame is capped at 1 MiB: the tab gets the files around this one that fit in 900 000 bytes of JSON.
  const { first, count } = fitWindow(files, index)
  const previous = diffStates.get(root)
  const open = randomBytes(6).toString('hex')
  diffStates.set(root, { root, files: files.slice(first, first + count), index: index - first, open, ...(reveal ? { reveal } : {}), hashes })
  try {
    await orcaApi.host.call('editor.open', tab)
  } catch (error) {
    // No tab opened: a later one must not show these files.
    if (previous) diffStates.set(root, previous)
    else diffStates.delete(root)
    throw error
  }
  await setWorking(root, null)
  // An open tab reads the new state on this event; a new one reads it when it starts.
  orcaApi.panels.post('diff.show', { root })
  await keepDiff(root)
  return { ok: true }
}

/**
 * Writes what the Diff tab of `root` shows to the plugin's storage: Orca stops an idle worker, and the next one builds the
 * state again from it (`restoreDiff`). A failed write is logged; the tab shows its files all the same.
 */
async function keepDiff(root: string): Promise<void> {
  const state = diffStates.get(root)
  if (!state) return
  const { path, to } = state.files[state.index]
  try {
    await orcaApi.storage.set(diffKey(root), { root, hashes: state.hashes, path, to, open: state.open, ...(state.reveal ? { reveal: state.reveal } : {}) })
  } catch (error) {
    orcaApi.log(`Diff tab not kept for ${root}: ${errorText(error)}`)
  }
}

/**
 * The Diff tab of `root` as the plugin's storage keeps it, built again as `openDiff` builds it, for a worker that starts with
 * nothing in memory; null when nothing is kept, and null with a line in the log when the value fails the check or git refuses
 * its commits (gone). Throws when the storage cannot be read, the repository cannot be opened or git was stopped (the time
 * limit of a read on a long history): the tab and the panel show that error, not the placeholder.
 */
async function restoreDiff(root: unknown): Promise<DiffKept | null> {
  if (typeof root !== 'string') return null
  const kept = (await orcaApi.storage.get(diffKey(root))) as any
  if (kept === null) return null
  const hashes: unknown = kept?.hashes
  // The hashes as readSelectionFiles takes them (1 to 500 full ones), checked here: its refusal of others is no git refusal.
  if (kept?.root !== root || typeof kept.path !== 'string' || typeof kept.to !== 'string' || typeof kept.open !== 'string' || !Array.isArray(hashes) || hashes.length < 1 || hashes.length > 500 || !hashes.every((hash) => typeof hash === 'string' && /^[0-9a-f]{40}$/.test(hash))) {
    orcaApi.log(`Diff tab not restored for ${root}: invalid value`)
    return null
  }
  let files: SelectionFile[]
  try {
    files = orderedFiles(buildFileTree(await readSelectionFiles(await gitFor(root), hashes)))
  } catch (error) {
    // Refused, not stopped: git answers a commit that is gone with an exit code; a stopped git has none.
    if (!(error instanceof GitError) || error.result.code === null) throw error
    orcaApi.log(`Diff tab not restored for ${root}: ${errorText(error)}`)
    return diffStates.get(root) ?? null
  }
  if (!files.length) return null
  // A `diff.open` or another read while git ran has set the state already: that one stays.
  const now = diffStates.get(root)
  if (now) return now
  const index = Math.max(0, files.findIndex((file) => file.path === kept.path && file.to === kept.to))
  const { first, count } = fitWindow(files, index)
  const reveal = typeof kept.reveal === 'string' && /^[0-9a-f]{12}$/.test(kept.reveal) ? kept.reveal : undefined
  const state: DiffKept = { root, files: files.slice(first, first + count), index: index - first, open: kept.open, ...(reveal ? { reveal } : {}), hashes }
  diffStates.set(root, state)
  return state
}

interface ReviewOpen {
  target?: ReviewTarget
  historyFiles?: SelectionFile[]
  expected?: { branch?: string; head?: string; from?: string | null }
  /** A view to show instead of the target's; null: the whole branch. */
  view?: ReviewView | null
  focus?: boolean
  post?: boolean
}

/** The `{from, to}` of 40 hex a request names, else null. */
const viewIn = (view: any): ReviewView | null =>
  [view?.from, view?.to].every(hash => typeof hash === 'string' && /^[0-9a-f]{40}$/.test(hash)) ? { from: view.from, to: view.to } : null

/** Rebuild the already shown review around its file. Only an explicit open may create or focus an editor. */
async function syncReviewTab(root: string, options: ReviewOpen = {}): Promise<{ ok: boolean; reason?: string }> {
  if (!(await isReviewMode(root))) return { ok: false, reason: t('reviewModeOff') }
  const previous = reviewTabs.get(root)
  const lastBranch = previous?.target.branch ?? await orcaApi.storage.get('tab:' + diffKey(root))
  let manualPath: string | undefined
  if (!options.target && typeof lastBranch !== 'string') {
    const manual = diffStates.get(root) ?? await restoreDiff(root)
    if (!manual) return { ok: false }
    manualPath = manual.files[manual.index].path
  }
  const git = await gitFor(root)
  let snapshot: HeadReview | undefined
  let reason: string | undefined
  try {
    snapshot = await currentReview(git)
  } catch (error) {
    reason = errorText(error)
  }
  const branch = snapshot?.branch ?? (typeof lastBranch === 'string' ? lastBranch : '')
  const head = snapshot?.head ?? ''
  const from = snapshot?.from ?? ''
  const expected = options.expected
  if (snapshot && expected && ((expected.branch !== undefined && expected.branch !== branch) ||
      (expected.head !== undefined && expected.head !== head) || (expected.from !== undefined && expected.from !== from))) {
    return { ok: false, reason: t('reviewRangeChanged') }
  }
  const saved = previous?.target.branch === branch ? previous.target
    : await orcaApi.storage.get(reviewTabKey(root, branch)) as SavedReviewTarget | null
  // A note's original context keeps the view the tab had, from storage too once Orca restarted the worker: the same view sent
  // again keeps the context; another view, or the whole branch, leaves it.
  let target: ReviewTarget | undefined = options.target?.historical && saved?.view ? { view: saved.view, ...options.target } : options.target ?? saved ?? undefined
  if (!target) {
    const last = previous?.target ?? (typeof lastBranch === 'string' && lastBranch !== branch
      ? await orcaApi.storage.get(reviewTabKey(root, lastBranch)) as SavedReviewTarget | null : null)
    const path = manualPath ?? last?.path
    target = path ? { path } : {}
  }
  const viewChanged = options.view !== undefined && (options.view?.from !== target.view?.from || options.view?.to !== target.view?.to)
  if (viewChanged) {
    // A view the panel picked replaces the original context of a note notes.open showed, too.
    const { view: _, historical: _h, historicalFrom: _f, ...rest } = target
    target = options.view ? { ...rest, view: options.view } : rest
  }
  if (!options.target && !viewChanged && previous && previous.target.branch === branch && previous.target.head === head &&
      previous.target.from === from && (!reason || reason === previous.state.reason)) return { ok: true }
  let files = snapshot?.files ?? []
  let view: ViewRange | undefined
  if (snapshot && target.historical) {
    try {
      files = options.historyFiles ?? (target.historicalFrom
        ? await reviewFilesBetween(git, target.historicalFrom, target.historical)
        : orderedFiles(buildFileTree(await readSelectionFiles(git, [target.historical]))))
    } catch (error) {
      reason = errorText(error)
      files = []
    }
  } else if (snapshot && target.view) {
    try {
      const shown = await readReviewView(git, snapshot, target.view)
      if (shown) ({ files, view } = shown)
      // A click on a view whose commit left the branch is stale; a refresh shows the whole branch.
      else if (options.target) return { ok: false, reason: t('reviewRangeChanged') }
      else {
        const { view: _, ...rest } = target
        target = rest
      }
    } catch (error) {
      reason = errorText(error)
      files = []
    }
  }
  const path = target.path
  let index = path ? files.findIndex(file => file.path === path) : 0
  if (index < 0 && path) index = files.findIndex(file => file.oldPath === path)
  // Another view keeps the file when it has it, else starts at its first.
  if (index < 0 && viewChanged && !target.historical && files.length) index = 0
  if (index < 0) {
    reason ??= t('reviewFileGone', { path: path! })
    files = []
  }
  // A response is capped at 1 MiB: the view's commits go with the files.
  const { first, count } = files.length ? fitWindow(files, index, 900_000 - (view ? new TextEncoder().encode(JSON.stringify(view)).length : 0)) : { first: 0, count: 0 }
  // A view has the same files at any HEAD: its tab keeps its opening and window, so a new commit does not rebuild it under the user.
  // A tab that shows another branch is rebuilt.
  const pinned = !options.target && !viewChanged && view !== undefined && saved != null && (!previous || previous.target === saved) &&
    !reason && !previous?.state.reason
  const open = pinned || (!options.target && !viewChanged && !previous && saved?.head === head && saved?.from === from) ? saved!.open : randomBytes(6).toString('hex')
  const state: DiffTabState = pinned && previous ? { ...previous.state, head } : {
    root, review: true, branch, head, open, files: files.slice(first, first + count), index: files.length ? index - first : 0,
    ...(target.reveal ? { reveal: target.reveal } : {}), ...(target.historical ? { historical: true } : {}),
    ...(target.list ? { list: true } : {}), ...(view ? { view: { ...view, count: view.hashes.length } } : {}), ...(reason ? { reason } : {})
  }
  const savedTarget = { ...target, ...(path && files[index] ? { path: files[index].path } : {}), branch, head, from, open }
  // New windows read diff.state as soon as editor.open mounts the frame.
  const tab = options.focus ? await diffTab(root) : undefined
  if (tab && 'reason' in tab) return { ok: false, reason: tab.reason }
  reviewTabs.set(root, { state, target: savedTarget })
  if (tab) {
    try { await orcaApi.host.call('editor.open', tab) } catch (error) {
      if (previous) reviewTabs.set(root, previous)
      else reviewTabs.delete(root)
      throw error
    }
  }
  await keepReviewTarget(root, savedTarget)
  if (options.focus) await setWorking(root, null)
  if (options.post !== false) orcaApi.panels.post('diff.show', { root })
  return { ok: true }
}

async function keepReviewTarget(root: string, target: SavedReviewTarget): Promise<void> {
  try {
    await orcaApi.storage.set(reviewTabKey(root, target.branch), { ...target })
    await orcaApi.storage.set('tab:' + diffKey(root), target.branch)
  } catch (error) {
    orcaApi.log(`Review Diff tab not kept for ${root}: ${errorText(error)}`)
  }
}

/** Keeps what `workingTabs` says of `root` for the next worker. */
async function setWorking(root: string, target: WorkingTarget | null): Promise<void> {
  const before = workingTabs.get(root)
  workingTabs.set(root, target)
  if (!target && before === null) return
  try {
    if (target) await orcaApi.storage.set(workingKey(root), { root, ...target })
    else await orcaApi.storage.delete(workingKey(root))
  } catch (error) {
    orcaApi.log(`Working copy in the Diff tab not kept for ${root}: ${errorText(error)}`)
  }
}

const listed = <T extends { path: string }>(files: T[], folders?: boolean): T[] => (folders ? orderedFiles(buildFileTree(files)) : files)

/** The uncommitted files as the Diff tab takes them, on the one it was on; when that one is gone, on the one now in its place. Null: the tab shows something else. */
async function workingDiff(root: unknown): Promise<DiffTabState | null> {
  if (typeof root !== 'string') return null
  let target = workingTabs.get(root)
  if (target === undefined) {
    const kept = (await orcaApi.storage.get(workingKey(root))) as any
    target = kept?.root === root && typeof kept.path === 'string' && Number.isInteger(kept.index) && typeof kept.open === 'string' ? { path: kept.path, index: kept.index, open: kept.open, ...(kept.folders === true ? { folders: true } : {}) } : null
    // An opening while the storage answered stays.
    if (workingTabs.has(root)) target = workingTabs.get(root)!
    else workingTabs.set(root, target)
  }
  if (!target) return null
  const git = await gitFor(root)
  const changes = await readChanges(git)
  const from = changes.head ?? (await emptyTree(git))
  const files = listed(changes.files, target.folders).map(({ status, path, oldPath }): SelectionFile => ({ status: status === '?' ? 'A' : status, path, ...(oldPath ? { oldPath } : {}), from: status === '?' ? null : from, to: WORKTREE }))
  // What the notes of the tab go by; before the first commit there is no version to write one against.
  const review = changes.head ? { branch: await branchName(git, changes.head), head: changes.head } : {}
  if (!files.length) return { root, working: true, ...review, files, index: 0, open: target.open, reason: t('changesNone') }
  const at = files.findIndex((file) => file.path === target.path)
  return { root, working: true, ...review, files, index: at < 0 ? Math.max(0, Math.min(target.index, files.length - 1)) : at, open: target.open }
}

async function visibleDiff(root: string): Promise<DiffTabState | null> {
  const working = await workingDiff(root)
  if (working) return working
  if (await isReviewMode(root)) {
    if (!reviewTabs.has(root)) await syncReviewTab(root, { post: false })
    return reviewTabs.get(root)?.state ?? null
  }
  const kept = diffStates.get(root) ?? await restoreDiff(root)
  if (!kept) return null
  const { hashes, ...state } = kept
  return state
}

/** Brings the Diff tab of `root` forward as it is: no new state, no `diff.show`, so it keeps its scroll. */
async function focusDiff({ root }: { root: string }): Promise<{ ok: boolean; reason?: string }> {
  // A worker Orca has restarted keeps the tab in the storage only.
  if (!(await visibleDiff(root))) return { ok: false }
  const tab = await diffTab(root)
  if ('reason' in tab) return { ok: false, reason: tab.reason }
  await orcaApi.host.call('editor.open', tab)
  return { ok: true }
}

export default function activate(orca: OrcaWorkerApi): void {
  // A worker Orca restarts begins with nothing in memory; the tests mount it again in the same process.
  diffStates.clear()
  workingTabs.clear()
  reviewTabs.clear()
  reviewPages.clear()
  reviewJobs.clear()
  setNotesLog((line) => orca.log(line))
  setPlaceLog((line) => orca.log(line))
  orcaApi = orca
  // A panel drops what it waited for from a worker before this one: that is never posted.
  orca.panels.post('worker.started', {})

  // Each request names the caller's language; set it before the handler runs.
  const handle = (name: string, handler: (input: any, context: PanelRequestContext) => unknown) =>
    orca.panels.handle(name, (input: any, context) => {
      setLocale(pickLocale(input?.locale))
      return handler(input, context)
    })

  handle('repo.resolve', async (input): Promise<RepoResult> => {
    const result = await resolveRepo(orca, await gitPath(), input?.root, input?.workspaceId)
    if (!result.ok) return result
    if (result.git) repos.set(result.repo.root, result.git)
    return { ok: true, repo: result.repo }
  })

  // A commit another program asked the panel to show (src/worker/reveal.ts): its repository and its full hash, once.
  handle('reveal.take', async (): Promise<RevealResult | null> => {
    const asked = takeReveal()
    if (!asked) return null
    const result = await resolveRepo(orca, await gitPath(), asked.root)
    if (!result.ok || !result.git) return null
    repos.set(result.repo.root, result.git)
    const hash = await result.git.run(['rev-parse', '--verify', '--quiet', `${asked.hash}^{commit}`])
    if (!hash.ok) return null
    const full = hash.stdout.trim()
    // The view of the commit in a review runs from its first parent; a root commit has none.
    const parent = await result.git.run(['rev-parse', '--verify', '--quiet', `${full}^1^{commit}`])
    return { repo: result.repo, hash: full, ...(parent.ok ? { parent: parent.stdout.trim() } : {}) }
  })

  handle('repo.refs', async ({ root }) => readRefs(await gitFor(root)))

  handle('repo.watch', async ({ root }, { panel }) => {
    const git = await gitFor(root)
    const previous = watchedBy.get(panel.id)
    watchedBy.set(panel.id, root)
    if (previous !== undefined && ![...watchedBy.values()].includes(previous)) {
      void watchers.get(previous)?.then((w) => w?.close())
      watchers.delete(previous)
    }
    if (!watchers.has(root)) {
      watchers.set(
        root,
        watchRepo(git, root, () => {
          orca.panels.post('repo.changed', { root })
          void inDiffOrder(root, () => syncReviewTab(root)).catch(error => orca.log(errorText(error)))
        }, () => orca.panels.post('changes.changed', { root })).catch(() => null)
      )
    }
    return { ok: (await watchers.get(root)) !== null }
  })

  handle('log.page', async ({ root, filter, skip, limit }) => {
    const pageSize = Number(limit ?? (await setting('pageSize', 300)))
    const size = Math.min(2000, Math.max(1, Number.isFinite(pageSize) ? Math.floor(pageSize) : 300))
    return readLogPage(await gitFor(root), filter ?? {}, Math.max(0, Math.floor(Number(skip) || 0)), size)
  })

  handle('log.selectionDepth', async ({ root, filter, skip, hashes }, { signal }) =>
    selectionDepth(await gitFor(root), filter, Math.max(0, Math.floor(Number(skip) || 0)), hashes, signal)
  )

  handle('commit.details', async ({ root, hash }) => readDetails(await gitFor(root), hash))

  handle('file.diff', async ({ root, hash, path, oldPath, wholeFile }) =>
    toWire(await readFileDiff(await gitFor(root), hash, path, oldPath, Boolean(wholeFile)))
  )

  // shortcut: the answer has no window, and the blobs add 106 bytes a file: a selection of more than ~3 800 files (50-character paths) passes Orca's 1 MiB; split Files into pages when that is needed.
  handle('selection.files', async ({ root, hashes }) => readSelectionFiles(await gitFor(root), hashes))

  handle('range.diff', async ({ root, from, to, path, oldPath, wholeFile }) =>
    toWire(await (to === WORKTREE ? readWorktreeDiff(await gitFor(root), from, path, oldPath, Boolean(wholeFile)) : readRangeDiff(await gitFor(root), from, to, path, oldPath, Boolean(wholeFile))))
  )

  handle('patch.create', async ({ root, hashes, path, overwrite }) =>
    createPatch(await gitFor(root), root, hashes, path, overwrite === true)
  )

  handle('action.check', async ({ root, kind, hashes }) => checkRewrite(await gitFor(root), kind, hashes))

  // Every request that changes the repository, backups included, first checks that git is new enough for the guards.
  handle('action.run', async ({ root, action, expectHead, backup, id }) => {
    const git = await gitFor(root)
    return exclusive(root, id, async () => {
      const old = await gitTooOld(git)
      if (old) return { ok: false, message: old }
      const hardReset = action?.kind === 'reset' && action?.mode === 'hard'
      const result = await runGuarded(git, { expectHead, backup }, 'HEAD', () => runAction(git, action), { hardReset, onHead: onHead(action) })
      orca.panels.post('repo.changed', { root })
      return result
    })
  })

  handle('branch.run', async ({ root, action, expectHead, backup, id }) => {
    const git = await gitFor(root)
    return exclusive(root, id, async () => {
      const old = await gitTooOld(git)
      if (old) return { ok: false, message: old }
      // A deleted branch's backup keeps that branch; every other branch action moves HEAD.
      const tip = action?.kind === 'delete' ? { branch: action.name } : 'HEAD'
      const result = await runGuarded(git, { expectHead, backup }, tip, () => runBranchAction(git, action), { onHead: onHead(action) })
      orca.panels.post('repo.changed', { root })
      return result
    })
  })

  handle('backup.check', async ({ root, kind, name }) => checkBackup(await gitFor(root), kind, name))

  handle('reset.check', async ({ root, target }) => checkReset(await gitFor(root), root, target))

  handle('backup.delete', async ({ root, action, id }) => {
    const git = await gitFor(root)
    return exclusive(root, id, async () => {
      const old = await gitTooOld(git)
      if (old) return { ok: false, message: old }
      const result = await deleteBackup(git, action)
      orca.panels.post('repo.changed', { root })
      return result
    })
  })

  handle('branch.check', async ({ root, name }) => checkRebaseOnto(await gitFor(root), name))

  handle('repo.fetch', async ({ root, id }) => {
    const git = await gitFor(root)
    return exclusive(root, id, async () => {
      const old = await gitTooOld(git)
      if (old) return { ok: false, message: old }
      const result = await fetchAll(git)
      if (result.ok) orca.panels.post('repo.changed', { root })
      return result
    })
  })

  handle('changes.list', async ({ root }) => readChanges(await gitFor(root)))

  handle('changes.notes', async ({ root }) => {
    const git = await gitFor(root)
    const notes = (await listNotes(orca.storage, git.root)).filter((n) => n.branch && n.resolvedAt === undefined)
    const count: Record<string, number> = {}
    if (notes.length) for (const n of (await workingThreads(git, notes, blobPairs)).notes) if (n.reviewPath && !n.outdated) count[n.reviewPath] = (count[n.reviewPath] ?? 0) + 1
    return count
  })

  handle('changes.stage', async ({ root, paths, on }) => {
    const git = await gitFor(root)
    if (paths !== null && !(Array.isArray(paths) && paths.length && paths.every((path) => typeof path === 'string'))) return { ok: false, message: t('diffInvalid') }
    const result = await exclusive(root, undefined, async () => {
      const old = await gitTooOld(git)
      if (old) return { ok: false, message: old }
      await stageChanges(git, paths, on === true)
      return { ok: true, message: '' }
    })
    orca.panels.post('changes.changed', { root })
    // Also after a refusal: some of the files may have gone in.
    return { ok: result.ok, message: result.message, changes: await readChanges(git) }
  })

  handle('changes.commit', async ({ root, message, stamp, id }) => {
    const git = await gitFor(root)
    return exclusive(root, id, async () => {
      const old = await gitTooOld(git)
      if (old) return { ok: false, message: old }
      const result = await commitChanges(git, String(message ?? ''), String(stamp ?? ''))
      if (result.ok) {
        orca.panels.post('changes.committed', { root, message: String(message) })
        orca.panels.post('repo.changed', { root })
      }
      orca.panels.post('changes.changed', { root })
      return result
    })
  })

  handle('changes.open', ({ root, path, folders }) => inDiffOrder(root, async () => {
    const { files } = await readChanges(await gitFor(root))
    const index = listed(files, folders === true).findIndex((file) => file.path === path)
    if (index < 0) return { ok: false, reason: t('changesGone') }
    const tab = await diffTab(root)
    if ('reason' in tab) return { ok: false, reason: tab.reason }
    const previous = workingTabs.get(root) ?? null
    // Set first: a tab that opens for it reads its state at once.
    await setWorking(root, { path, index, open: randomBytes(6).toString('hex'), ...(folders === true ? { folders } : {}) })
    try {
      await orca.host.call('editor.open', tab)
    } catch (error) {
      await setWorking(root, previous)
      throw error
    }
    orca.panels.post('diff.show', { root })
    orca.panels.post('diff.current', { root, path, working: true })
    return { ok: true }
  }))

  handle('push.check', async ({ root }) => checkPush(await gitFor(root)))

  handle('push.run', async ({ root, push, id }) => {
    const git = await gitFor(root)
    return exclusive(root, id, async () => {
      const old = await gitTooOld(git)
      if (old) return { ok: false, message: old }
      const result = await runPush(git, push)
      // A push moves the remote-tracking branch and may set the upstream; a backup may have been made even when it failed.
      orca.panels.post('repo.changed', { root })
      return result
    })
  })

  handle('review.mode', ({ root, active }) => inDiffOrder(root, async () => {
    await gitFor(root)
    if (typeof active !== 'boolean') return { active: await isReviewMode(root) }
    if (active !== await isReviewMode(root)) {
      await orca.storage.set('mode:' + diffKey(root), active)
      reviewTabs.delete(root)
      await setWorking(root, null)
      if (active) await syncReviewTab(root, { post: false })
      orca.panels.post('diff.show', { root })
    }
    return { active }
  }))

  // A view no longer valid gives the whole branch, marked `gone`.
  handle('review.snapshot', async ({ root, cursor, view }) => {
    if (cursor) {
      const page = reviewPages.get(root)
      if (!page || page.id !== cursor.id) throw new Error(t('reviewRangeChanged'))
      return reviewPage(page.snapshot, page.id, cursor)
    }
    return inDiffOrder(root, async () => {
      const git = await gitFor(root)
      const whole = await currentReview(git)
      const shown = view == null ? whole : await readReviewView(git, whole, view)
      const snapshot = shown ?? whole
      const cached = reviewPages.get(root)
      const id = cached?.snapshot === snapshot ? cached.id : randomBytes(6).toString('hex')
      reviewPages.set(root, { id, snapshot })
      return shown ? reviewPage(snapshot, id) : { ...reviewPage(snapshot, id), gone: true as const }
    })
  })

  handle('review.diffOpen', ({ root, path, from, to, note, branch, view }) => inDiffOrder(root, async () => {
    if (path !== undefined && typeof path !== 'string') return { ok: false, reason: t('diffInvalid') }
    const reveal = typeof note === 'string' && /^[0-9a-f]{12}$/.test(note) ? note : undefined
    // A file of a view runs from..to of the view, not of the branch.
    const shown = viewIn(view)
    if (view != null && (!shown || (from !== undefined && from !== shown.from) || (to !== undefined && to !== shown.to))) return { ok: false, reason: t('reviewRangeChanged') }
    return syncReviewTab(root, { target: { ...(path ? { path } : { list: true }), ...(reveal ? { reveal } : {}), ...(shown ? { view: shown } : {}) }, expected: shown ? { branch } : { branch, from, head: to }, focus: true })
  }))

  handle('review.diffRefresh', ({ root, head, from, branch, view }) =>
    // No view at all (the tab asking to be built anew) leaves the view the panel picked; null is the whole branch.
    inDiffOrder(root, () => syncReviewTab(root, { expected: { head, from, branch }, view: view === undefined ? undefined : viewIn(view) })))

  // A thread the tab's view does not show: the tab opens it in the whole branch, and the panel leaves its view.
  handle('review.whole', ({ root, id }) => inDiffOrder(root, async () => {
    const git = await gitFor(root)
    const note = typeof id === 'string' && /^[0-9a-f]{12}$/.test(id) ? (await listNotes(orca.storage, git.root)).find(n => n.id === id) : undefined
    const [placed] = note ? (await reviewThreads(git, [note], await currentReview(git), blobPairs)).notes : []
    if (!placed) return { ok: false, reason: t('noteGone') }
    const opened = await syncReviewTab(git.root, { target: { ...(placed.reviewPath ? { path: placed.reviewPath } : { list: true }), reveal: placed.id }, focus: true })
    if (opened.ok) orca.panels.post('review.view', { root: git.root, view: null })
    return opened
  }))

  // In the order of the clicks, whichever git answers first.
  handle('diff.open', (input) => inDiffOrder(input?.root, () => openDiff(input)))

  handle('diff.openFile', async ({ root, path }) => {
    if (typeof root !== 'string' || typeof path !== 'string' || !path || isAbsolute(path)) {
      return { ok: false, reason: t('diffFileUnavailable') }
    }
    const target = resolve(root, path)
    const file = relative(root, target).split(sep).join('/')
    if (!file || isAbsolute(file) || file.split('/').some((part) => part === '..' || part.toLowerCase() === '.git') || !realFile(root, file)) {
      return { ok: false, reason: t('diffFileUnavailable') }
    }
    const workspace = await workspaceFor(orca, root, await gitPath(), target)
    if (!workspace) return { ok: false, reason: t('diffFileUnavailable') }
    await orca.host.call('editor.open', { workspaceId: workspace.id, path: relative(workspace.path, target).split(sep).join('/') })
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    await orca.host.call('commands.run', { action: 'sidebar.explorer.toggle' })
    return { ok: true }
  })

  handle('diff.focus', focusDiff)

  // Every read has the note to reveal, with the same `open`: the tab reveals it once per `open` (it may read twice, when it starts and on `diff.show`).
  handle('diff.state', async ({ root }) => {
    if (!(await isReviewMode(root)) || reviewTabs.has(root)) return visibleDiff(root)
    return inDiffOrder(root, () => visibleDiff(root))
  })

  // Another file of the tab: the note to reveal goes, the opening stays.
  handle('diff.index', ({ root, index, open, path: shown }) => inDiffOrder(root, async () => {
    const working = await workingDiff(root)
    if (working) {
      const path = typeof shown === 'string' ? shown : working.files[index]?.path
      if ((open && open !== working.open) || !Number.isInteger(index) || path === undefined) return { ok: false }
      await setWorking(root, { ...workingTabs.get(root), path, index, open: working.open })
      orca.panels.post('diff.current', { root, path, working: true })
      return { ok: true }
    }
    if (await isReviewMode(root)) {
      const state = await visibleDiff(root)
      if (!state || (open && open !== state.open) || !Number.isInteger(index) || !state.files[index]) return { ok: false }
      const { reveal, list, ...target } = reviewTabs.get(root)!.target
      const kept = { ...target, path: state.files[index].path }
      const { reveal: oldReveal, list: oldList, ...shown } = state
      reviewTabs.set(root, { state: { ...shown, index }, target: kept })
      await keepReviewTarget(root, kept)
      orca.panels.post('diff.current', { root, path: kept.path })
      return { ok: true }
    }
    // A worker Orca has restarted keeps the tab in the storage only.
    // shortcut: over 900 000 bytes of files, the restored window may start elsewhere than the tab's, so `index` may name another file; keep the window's start in the storage if that matters.
    const state = diffStates.get(root) ?? (await restoreDiff(root))
    if (!state || (open && open !== state.open) || !Number.isInteger(index) || index < 0 || index >= state.files.length) return { ok: false }
    diffStates.set(root, { root, files: state.files, index, open: state.open, hashes: state.hashes })
    orca.panels.post('diff.current', { root, path: state.files[index].path })
    await keepDiff(root)
    return { ok: true }
  }))

  // An upload can precede the frame's first draft-index write. Protect that copy until the index
  // or a saved message takes ownership; abandoned uploads age out with other unattached files.
  const uploads = new Map<string, Map<string, number>>()
  const recentUploads = (root: string) => {
    const pending = uploads.get(root) ?? new Map<string, number>()
    for (const [id, until] of pending) if (until <= Date.now()) pending.delete(id)
    return pending
  }
  const uploaded = <T extends {ok: true; image?: NoteImage} | {ok: false}>(root: string, result: T): T => {
    if (result.ok && result.image) {
      const pending = recentUploads(root)
      pending.set(result.image.id, Date.now() + 86400000)
      uploads.set(root, pending)
    }
    return result
  }

  /** Removes the files of `images` that no message of a note of `root` uses any more, and the unused files older than a day. Best effort: never throws. */
  const dropFiles = async (root: string, images: (NoteImage[] | undefined)[]): Promise<void> => {
    try {
      const notes = await listNotes(orca.storage, root)
      // Until a Diff frame imports its 0.8 drafts, any saved image may still belong to the editor.
      const drafts = await orca.storage.get(diffKey(root) + ':draftImages')
      if (!Array.isArray(drafts) || !drafts.every(id => typeof id === 'string')) return
      const kept = [...drafts, ...recentUploads(root).keys()]
      dropImages(root, images.flatMap(list => list ?? []).map(i => i.id).filter(id => !kept.includes(id)), notes)
      sweepImages(root, notes, Date.now(), kept)
    } catch (error) {
      orca.log(`images not removed for ${root}: ${errorText(error)}`)
    }
  }

  /** Some answers were read and could not be stored: the others are stored. */
  class AnswersRefused extends Error {}

  /** Stores the answers the agent has written for `root` and tells the panels. Throws when they cannot be read, or an `AnswersRefused` when some cannot be stored. */
  const ingest = async (root: string): Promise<void> => {
    const before = await listNotes(orca.storage, root)
    const found = readAnswers(root, before)
    if (!found.size) return
    // The pictures an answer shows go in as files of their own; the same ones again give the same ids.
    for (const [id, answer] of found) {
      const images = answerImages(root, reviewPaths(root, answer.review).answers, answer.body)
      if (images.length) found.set(id, { ...answer, images })
    }
    const { changed, refused } = await setAnswers(orca.storage, root, found)
    // The pictures of an answer that was replaced or not kept go when no message uses them.
    await dropFiles(root, [...found.values(), ...before.filter((n) => found.has(n.id)).flatMap((n) => n.messages.filter((m) => m.author === 'agent'))].map((m) => m.images))
    if (changed) orca.panels.post('notes.changed', { root })
    // The ones stored stay stored; the caller tells the user about the rest.
    if (refused.length) throw new AnswersRefused(`${refused.length} of ${found.size}: ${refused[0].error}`)
  }

  orca.events.on('agent.status.changed', async ({ state }) => {
    // An agent that has stopped may have left edits behind.
    if (state !== 'working') for (const root of new Set(watchedBy.values())) orca.panels.post('changes.changed', { root })
    try {
      for (const root of await pendingRoots(orca.storage)) {
        try {
          // Frames share the storage: only the top level of a repository is read in, and one that is not is skipped.
          await ingest((await gitFor(root)).root)
        } catch (error) {
          orca.log(`${error instanceof AnswersRefused ? 'answers not stored' : 'answers not read'} for ${root}: ${errorText(error)}`)
        }
      }
    } catch (error) {
      orca.log(`answers not read: ${errorText(error)}`)
    }
  })

  const ingestWarning = async (key: string) => {
    let warning = ''
    try {
      await ingest(key)
    } catch (error) {
      orca.log(`${error instanceof AnswersRefused ? 'answers not stored' : 'answers not read'}: ${errorText(error)}`)
      // Most likely the stored value would pass Orca's 262144 bytes: the user has to know, and can free space.
      warning = t('notesAnswersFailed', { error: errorText(error) })
    }
    return warning
  }

  /** The current review, when it is of `branch` from `from` and `head` is its HEAD or one the branch has grown past since it was shown. */
  const checkedReview = async (git: Git, branch?: string, head?: string, from?: string) => {
    if (!await isReviewMode(git.root)) throw new Error(t('reviewRangeChanged'))
    const snapshot = await currentReview(git)
    if ((head !== undefined && snapshot.head !== head && !snapshot.hashes.includes(head)) || (branch !== undefined && snapshot.branch !== branch) || (from !== undefined && snapshot.from !== from)) throw new Error(t('reviewRangeChanged'))
    return snapshot
  }

  /** Whether a request is about the uncommitted files, by the view it names. */
  const isWorking = (view: any): boolean => view?.to === WORKTREE

  /** The branch now, for a request about the uncommitted files; refused when it is not the one the frame shows. */
  const checkedWorking = async (git: Git, branch?: string) => {
    const review = await workingReview(git)
    if (branch !== undefined && branch !== review.branch) throw new Error(t('reviewRangeChanged'))
    return review
  }

  /** What a change of a stored note is checked against. Without the review mode the branch is enough: the notes are those of the uncommitted files. */
  const noteScope = async (git: Git, branch?: string, head?: string) => ((await isReviewMode(git.root)) ? checkedReview(git, branch, head) : checkedWorking(git, branch))

  /**
   * `review` showing `view`, or the whole branch without one; refused when the view is no longer valid. `head`: the HEAD the
   * frame shows. A view has the same files at any HEAD; the whole branch at an older one is not the current files, so it is refused.
   */
  const viewOf = async (git: Git, review: HeadReview, view: unknown, head?: string) => {
    if (view == null && head !== undefined && head !== review.head) throw new Error(t('reviewRangeChanged'))
    const shown = view == null ? review : await readReviewView(git, review, view)
    if (!shown) throw new Error(t('reviewRangeChanged'))
    return shown
  }

  handle('notes.review', async ({ root, branch, head, view }) => {
    const git = await gitFor(root)
    if (isWorking(view)) {
      await checkedWorking(git, branch)
      const told = await ingestWarning(git.root)
      const { notes, cut } = fitList((await workingThreads(git, await listNotes(orca.storage, git.root), blobPairs)).notes)
      return { notes, legacy: [], warning: [told, cut ? t('notesCut', { count: cut }) : ''].filter(Boolean).join(' ') }
    }
    const review = await checkedReview(git, branch, head)
    const shown = await viewOf(git, review, view, head)
    let warning = await ingestWarning(git.root)
    const stored = await listNotes(orca.storage, git.root)
    const threads = await reviewThreads(git, stored, review, blobPairs, shown.view && { to: shown.view.to, files: shown.files })
    const { legacy } = threads
    // The commits do not have the code of a note on an uncommitted file yet: it is not outdated, it waits in the Changes section.
    const { held } = threads.notes.some(n => n.working && n.outdated) ? await workingThreads(git, stored.filter(n => n.working && n.branch === review.branch), blobPairs) : { held: new Set<string>() }
    const placed = threads.notes.filter(n => !n.outdated || !held.has(n.id))
    // In the whole branch too: its Outdated group names the commit. On the stored lines: a view put its own in `placed`.
    const byId = new Map(stored.map(n => [n.id, n]))
    const changed = await changedBy(git, placed.filter(n => n.outdated).map(n => ({ ...byId.get(n.id)!, outdated: true as const })), review.head, blobPairs)
    const notes = placed.map(n => changed.has(n.id) ? { ...n, changedBy: changed.get(n.id) } : n)
    const kept = fitList([...notes, ...legacy])
    if (kept.cut) warning = [warning, t('notesCut', { count: kept.cut })].filter(Boolean).join(' ')
    const ids = new Set(kept.notes.map(n => n.id))
    return { notes: notes.filter(n => ids.has(n.id)), legacy: legacy.filter(n => ids.has(n.id)), warning }
  })

  handle('notes.include', async ({ root, branch, head, id }) => {
    const git = await gitFor(root)
    const review = await checkedReview(git, branch, head)
    const { legacy } = await reviewThreads(git, (await listNotes(orca.storage, git.root)).filter(n => n.id === id), review, blobPairs)
    if (!legacy.length) return { ok: false, reason: t('noteInvalid') }
    return told(git.root, await includeNote(orca.storage, git.root, id, review.branch))
  })

  handle('drafts.place', async ({ root, branch, head, view, anchors }) => {
    const git = await gitFor(root)
    if (!Array.isArray(anchors) || anchors.length > MAX_DRAFTS) throw new Error(t('noteInvalid'))
    if (isWorking(view)) await checkedWorking(git, branch)
    const review = isWorking(view) ? await workingReview(git, anchors.flatMap((d) => (typeof d?.anchor?.path === 'string' ? [d.anchor] : []))) : await checkedReview(git, branch, head)
    const shown: { files: SelectionFile[]; view?: ViewRange } = isWorking(view) ? review : await viewOf(git, review as HeadReview, view, head)
    return Promise.all(anchors.map(async (d) => {
      const anchor = checkDraft({ ...d.anchor, quote: '', body: 'draft' })
      if (!anchor) return {}
      const owner = d.branch ?? await legacyOwner(git, anchor.rev)
      if (!owner || !d.branch && owner === review.branch && !review.hashes.includes(anchor.rev)) return {}
      if (owner !== review.branch) return { branch: owner }
      // As a note: a view older than the version the draft was typed on does not show it.
      if (shown.view && typeof d.version === 'string' && d.version !== shown.view.to && (await isAncestor(git, shown.view.to, d.version)) === true) return { branch: owner }
      const at = await reviewAnchor(git, anchor, shown.files, blobPairs)
      const file = at && shown.files.find(f => f.path === at.reviewPath)
      return { branch: owner, ...(at && file ? { at: { ...draftCoordinates(anchor), start: at.start, end: at.end, path: anchor.side === 'old' ? file.oldPath ?? file.path : file.path, rev: anchor.side === 'old' ? file.from : file.to === WORKTREE ? review.head : file.to, blob: anchor.side === 'old' ? file.oldBlob : file.newBlob }, path: file.path } : {}) }
    }))
  })

  handle('drafts.paths', async ({ root, branch, paths, images }) => {
    const git = await gitFor(root)
    const key = diffKey(git.root) + ':drafts:' + branch
    if (paths === undefined) return (await orca.storage.get(key)) ?? []
    if (!Array.isArray(paths) || paths.length > MAX_DRAFTS + 1 || !paths.every(p => typeof p === 'string' && p.length <= 4096)) throw new Error(t('noteInvalid'))
    if (images !== undefined) {
      if (!Array.isArray(images) || images.length > (MAX_DRAFTS + 1) * MAX_IMAGES || !images.every(i => typeof i === 'string' && /^[0-9a-f]{12}\.(png|jpg|gif|webp)$/.test(i))) throw new Error(t('noteInvalid'))
      await orca.storage.set(diffKey(git.root) + ':draftImages', images)
      for (const id of images) uploads.get(git.root)?.delete(id)
    }
    await orca.storage.set(key, paths)
    orca.panels.post('drafts.changed', { root })
    return paths
  })

  handle('notes.list', async ({ root }) => {
    const git = await gitFor(root)
    const key = git.root
    let warning = await ingestWarning(key)
    const all = await listNotes(orca.storage, key)
    const outdated = await outdatedAtHead(git, all, blobPairs)
    // Copies: the mark holds for HEAD as it is now, and is never stored.
    const { notes, cut } = fitList(all.map((n) => (outdated.has(n.id) ? { ...n, outdated: true as const } : n)))
    if (cut) warning = [warning, t('notesCut', { count: cut })].filter(Boolean).join(' ')
    return warning ? { notes, warning } : { notes }
  })

  // A note written in a commit the tab does not show: the tab opens the commit whose own diff shows it, and the panel selects that commit.
  handle('notes.open', ({ root, id }) => inDiffOrder(root, async () => {
    const git = await gitFor(root)
    const key = git.root
    const note = (await listNotes(orca.storage, key)).find((n) => n.id === id)
    if (!note) return { ok: false, reason: t('noteGone') }
    const inReview = await isReviewMode(key)
    if (inReview) {
      const visible = await reviewThreads(git, [note], await currentReview(git), blobPairs)
      if (!visible.notes.length && !visible.legacy.length) return { ok: false, reason: t('noteGone') }
    }
    const range = inReview ? note.range : undefined
    const hash = range?.to ?? await findNoteCommit(git, note)
    if (!hash) return { ok: false, reason: t('noteCommitMissing') }
    const files = range ? await reviewFilesBetween(git, range.from, range.to)
      : orderedFiles(buildFileTree(await readSelectionFiles(git, [hash])))
    const index = noteFileIndex(files, note, -1)
    if (index < 0) return { ok: false, reason: t('noteFileMissing') }
    if (inReview) {
      return syncReviewTab(key, { target: { historical: hash, ...(range ? { historicalFrom: range.from } : {}), path: files[index].path, reveal: note.id }, historyFiles: files, focus: true })
    }
    const shown = await showDiff(key, [hash], files, index, note.id)
    if (shown.ok) orca.panels.post('commit.reveal', { root: key, hash, path: files[index].path })
    return shown
  }))

  // The notes of other versions of the frame's files, carried or outdated. The frame sends only files whose path a note has,
  // at most PLACE_FILES a request.
  handle('notes.place', async ({ root, files }) => {
    try {
      if (Array.isArray(files) && files.length > PLACE_FILES) throw new Error(t('notesPlaceTooMany', { count: PLACE_FILES }))
      if (!Array.isArray(files)) throw new Error(t('invalidSelection'))
      const git = await gitFor(root)
      return { places: await placeNotes(git, await listNotes(orca.storage, git.root), files, blobPairs) }
    } catch (error) {
      // A frame shows no carried notes then and says nothing: the log is where to look.
      orca.log(`notes not placed: ${errorText(error)}`)
      throw error
    }
  })

  /** Tells the panels when a change of the notes of `root` went through. */
  const told = (root: string, result: NoteResult, images: NoteImage[] = []): NoteResult => {
    if (result.ok) {
      for (const image of images) uploads.get(root)?.delete(image.id)
      orca.panels.post('notes.changed', { root })
    }
    return result
  }

  /** The images of a new message, checked against the files; or why not. */
  const withImages = async (git: Git, images: unknown): Promise<{ ok: true; images: NoteImage[] } | { ok: false; reason: string }> => {
    const checked = checkImages(git.root, images)
    if (checked.ok && checked.images.length) await exclude(git, git.root, '.orca-git-log/')
    return checked
  }

  // The anchor must be on a file of what the user was shown: the view, or the whole branch at the HEAD shown, which may be older.
  handle('notes.add', async ({ root, draft, branch, head, view }) => {
    const git = await gitFor(root)
    const key = git.root
    const checked = await withImages(git, draft?.images)
    if (!checked.ok) return checked
    try {
      if (isWorking(view)) {
        const working = await checkedWorking(git, branch)
        // The file may have changed since the tab read it. The note is about the version shown, which reading it has stored: it is
        // carried to the later one like any other note.
        const known = checkDraft(draft) && (await git.run(['cat-file', '-t', draft.blob])).stdout.trim() === 'blob'
        if (!known) return { ok: false, reason: t('reviewRangeChanged') }
        return told(key, await addNote(orca.storage, key, { ...draft, images: checked.images }, Date.now(), working.branch, undefined, true), checked.images)
      }
      const review = await checkedReview(git, branch, head)
      const shown = await viewOf(git, review, view)
      const to = shown.view?.to ?? head ?? review.head
      const range = { from: shown.view?.from ?? review.from, to }
      const files = shown.view || to === review.head ? shown.files : await reviewFilesBetween(git, review.from, to)
      const anchor = checkDraft(draft)
      const file = anchor && files.find(f => anchor.side === 'new'
        ? f.path === anchor.path && f.newBlob === anchor.blob && f.to === anchor.rev
        : (f.oldPath ?? f.path) === anchor.path && f.oldBlob === anchor.blob && f.from === anchor.rev)
      if (!file) return { ok: false, reason: t('reviewRangeChanged') }
      return told(key, await addNote(orca.storage, key, { ...draft, oldTarget: draft.side === 'old' ? file.newBlob ?? null : undefined, images: checked.images }, Date.now(), review.branch, range), checked.images)
    } catch (error) { return { ok: false, reason: errorText(error) } }
  })

  const noteAction = (name: string, run: (input: any) => Promise<NoteResult>) => handle(name, async input => {
    try {
      const git = await gitFor(input.root)
      const [note] = (await listNotes(orca.storage, git.root)).filter(n => n.id === input.id)
      if (!note) return { ok: false, reason: t('noteMissing') }
      // A note on uncommitted code needs no review, nor a base for one.
      const review = note.working ? await checkedWorking(git, input.branch) : await noteScope(git, input.branch, input.head)
      if (note.branch !== review.branch && (note.branch || !(await reviewThreads(git, [note], review, blobPairs)).notes.length)) return { ok: false, reason: t('reviewRangeChanged') }
      return await run(input)
    } catch (error) { return { ok: false, reason: errorText(error) } }
  })

  noteAction('notes.reply', async ({ root, id, body, images }) => {
    const git = await gitFor(root)
    const key = git.root
    const checked = await withImages(git, images)
    if (!checked.ok) return checked
    return told(key, await replyNote(orca.storage, key, id, body, checked.images), checked.images)
  })

  noteAction('notes.edit', async ({ root, id, message, body }) => {
    const key = (await gitFor(root)).root
    return told(key, await editMessage(orca.storage, key, id, message, body))
  })

  noteAction('notes.resolve', async ({ root, id, resolved }) => {
    const key = (await gitFor(root)).root
    return told(key, await resolveNote(orca.storage, key, id, resolved))
  })

  /** Removes the folders of `reviews` that no message of a note of `root` references any more. */
  const dropReviews = async (root: string, reviews: (string | undefined)[]): Promise<void> => {
    const left = new Set((await listNotes(orca.storage, root)).flatMap((n) => n.messages.map((m) => m.review)))
    for (const review of new Set(reviews)) if (review && !left.has(review)) removeReview(root, review)
  }

  noteAction('notes.resend', async ({ root, id }) => {
    const key = (await gitFor(root)).root
    const note = (await listNotes(orca.storage, key)).find((n) => n.id === id)
    const before = note && waitingFor(note)
    const result = await resendNote(orca.storage, key, id)
    // The messages left their send: the folder goes with the last message of it.
    if (result.ok) await dropReviews(key, [before])
    return told(key, result)
  })

  noteAction('notes.remove', async ({ root, id, message }) => {
    const key = (await gitFor(root)).root
    const gone = (await listNotes(orca.storage, key)).find((n) => n.id === id)?.messages.find((m) => m.id === message)
    const result = await removeMessage(orca.storage, key, id, message)
    if (result.ok) {
      await dropReviews(key, [gone?.review])
      await dropFiles(key, [gone?.images])
    }
    return told(key, result)
  })

  handle('notes.delete', async ({ root, ids, all, branch, head }) => {
    const git = await gitFor(root)
    const key = git.root
    let gone: ReviewNote[]
    try {
      // All: the threads a cut list did not show go too.
      const review = await noteScope(git, branch, head)
      const candidates = (await listNotes(orca.storage, key)).filter(n => all === true || (Array.isArray(ids) && ids.includes(n.id)))
      const scope = await reviewThreads(git, candidates, review, blobPairs)
      gone = await deleteNotes(orca.storage, key, [...scope.notes, ...(all === true ? [] : scope.legacy)].map(n => n.id))
    } catch (error) {
      return { ok: false, reason: t('notesSaveFailed', { error: errorText(error) }) }
    }
    if (gone.length) {
      await dropReviews(key, gone.flatMap((n) => n.messages.map((m) => m.review)))
      await dropFiles(key, gone.flatMap((n) => n.messages.map((m) => m.images)))
      orca.panels.post('notes.changed', { root: key })
    }
    return { ok: true }
  })

  /** The record of the agent the last send of `key` went to; null when it is missing or does not fit the repository (frames share the storage). */
  const agentRecord = async (key: string): Promise<{ terminalId: string; agent: string } | null> => {
    try {
      const stored = (await orca.storage.get(agentKey(key))) as { root?: unknown; terminalId?: unknown; agent?: unknown } | null
      if (stored?.root !== key || typeof stored.terminalId !== 'string' || !stored.terminalId || typeof stored.agent !== 'string' || !AGENT_KIND.test(stored.agent)) return null
      return { terminalId: stored.terminalId, agent: stored.agent }
    } catch {
      return null
    }
  }

  /** Whether the agent of `record` is free: `agents.list` (the focused workspace) holds its terminal with the same kind in state `done`. Orca not saying is not free. */
  const isFree = async (record: { terminalId: string; agent: string }): Promise<boolean> => {
    try {
      const { agents } = (await orca.host.call('agents.list')) as { agents?: { terminalId: string | null; agent: string | null; state: string }[] }
      const found = Array.isArray(agents) ? agents.find((a) => a?.terminalId === record.terminalId) : undefined
      return found?.agent === record.agent && found.state === 'done'
    } catch {
      return false
    }
  }

  /** Whether the prompt of `key` may be typed into a terminal: the review id and the guide's name (hex) add no character the check refuses, so any stand in. */
  const typable = (key: string): boolean => promptRefusal(reviewPrompt(reviewPaths(key, '000000000000'), guidePath(key, '')), true) === null

  handle('notes.agent', async ({ root }) => {
    const key = (await gitFor(root)).root
    const record = typable(key) ? await agentRecord(key) : null
    return { agent: record && (await isFree(record)) ? record.agent : null }
  })

  /** The main terminal agents of the focused workspace (`agents.list` rows with a terminal and no dispatched task), but the earlier agent's; none when the prompt cannot be typed or Orca does not say. */
  const sessionTerminals = async (key: string): Promise<SessionAgent[]> => {
    if (!typable(key)) return []
    const record = await agentRecord(key)
    try {
      const { agents } = (await orca.host.call('agents.list')) as { agents?: { terminalId: string | null; title: string | null; agent: string | null; state: string; task?: unknown }[] }
      return (Array.isArray(agents) ? agents : [])
        .filter((a) => typeof a?.terminalId === 'string' && a.terminalId !== '' && !a.task && typeof a.agent === 'string' && AGENT_KIND.test(a.agent) && a.terminalId !== record?.terminalId)
        .map((a): SessionAgent => ({ kind: 'terminal', id: a.terminalId!, agent: a.agent!, title: oneLine(a.title ?? ''), free: a.state === 'done' }))
    } catch {
      return []
    }
  }

  /** Orca's CLI (the Orca CLI setting, or found by `orcaCliPath`) when it can send to a chat, else null; the log says why not (never the variables themselves). */
  const chatCli = async (): Promise<string | null> => {
    const named = await setting('orcaCliPath', '').then((value) => (typeof value === 'string' ? value : ''), () => '')
    const cli = orcaCliPath(process.env, process.platform, named)
    if (!cli) {
      orca.log(named.trim() ? `Orca CLI setting "${named.trim().slice(0, 200)}" is not a runnable file or name: chats are not offered` : 'Orca CLI not found in the absolute folders of PATH: chats are not offered')
      return null
    }
    const refusal = await chatSendRefusal(cli)
    if (refusal === null) return cli
    orca.log(`Orca CLI ${cli} cannot send to a chat (${refusal}): chats are not offered`)
    return null
  }

  /** The chats of the workspace that holds `key`, through Orca's CLI `cli`; none without it or a workspace. */
  const sessionChats = async (key: string, cli: string | null): Promise<SessionAgent[]> => {
    const workspace = cli ? await workspaceFor(orca, key, await gitPath()).catch(() => null) : null
    return workspace ? (await listChats(cli!, workspace.path)).map((c): SessionAgent => ({ kind: 'chat', id: c.id, agent: c.agent, title: c.title, free: true })) : []
  }

  handle('notes.sessionAgents', async ({ root }) => {
    const key = (await gitFor(root)).root
    const cli = await chatCli()
    return { cli: cli !== null, agents: [...(await sessionChats(key, cli)), ...(await sessionTerminals(key))] }
  })

  /** `target` as an agent of the session to send to: a chat by its Orca session id or a terminal by its id; false when it is neither. */
  const sessionTarget = (target: unknown): SessionTarget | false => {
    const { kind, id } = (target ?? {}) as { kind?: unknown; id?: unknown }
    if (kind === 'chat' && typeof id === 'string' && CHAT_ID.test(id)) return { kind, id }
    if (kind === 'terminal' && typeof id === 'string' && id !== '' && id.length <= 256) return { kind, id }
    return false
  }

  /**
   * Writes the review folder, marks the notes sent, then starts a new agent of the kind `agent` names, gives the prompt to the agent of
   * the session `target` names (a chat through Orca's CLI, a terminal agent when it is free), or, without either, types it into the
   * earlier agent's terminal when it is free; a failed delivery takes the mark off again.
   */
  const sendNotes = async (git: Git, key: string, ids: unknown, agent: unknown, branch: string | undefined, head: string | undefined, allowOutdated: boolean, target?: unknown, working = false): Promise<{ ok: true; review: string; to: 'same' | 'new' | 'session' } | { ok: false; reason: string }> => {
    // Not resolved, not waiting for an answer (one send at a time per thread), with text not sent.
    const unsentNotes = async () => (await listNotes(orca.storage, key)).filter((n) => Array.isArray(ids) && ids.includes(n.id) && stateOf(n) === 'unsent')
    let reviewed: { branch: string; head: string; from: string; files: SelectionFile[] } = working ? await checkedWorking(git, branch) : await checkedReview(git, branch, head)
    const still = () => (working ? checkedWorking(git, reviewed.branch) : checkedReview(git, reviewed.branch, reviewed.head, reviewed.from))
    if (!(await unsentNotes()).length) return { ok: false, reason: t('reviewNothing') }
    // A named kind always starts a new agent; none (absent or null) means the earlier one, whose terminal takes only a prompt that can be typed.
    const named = agent !== undefined && agent !== null
    const session = target === undefined || target === null ? null : sessionTarget(target)
    if (session === false || (session && named)) return { ok: false, reason: t('reviewBadAgent', { agent: oneLine(named ? String(agent) : JSON.stringify(target) ?? '', 64) }) }
    const same = named || session || !typable(key) ? null : await agentRecord(key)
    if (!named && !same && !session) return { ok: false, reason: t('reviewPickAgent') }
    if (named && (typeof agent !== 'string' || !AGENT_KIND.test(agent))) return { ok: false, reason: t('reviewBadAgent', { agent: String(agent).slice(0, 64) }) }
    const workspace = named ? await workspaceFor(orca, key, await gitPath()) : null
    if (named && !workspace) return { ok: false, reason: t('reviewNoWorkspace') }
    // The agent of the session as it is listed now: one that closed since the menu opened takes nothing.
    const cli = session && session.kind === 'chat' ? await chatCli() : null
    const listed = session ? (session.kind === 'chat' ? await sessionChats(key, cli) : await sessionTerminals(key)).find((a) => a.kind === session.kind && a.id === session.id) : undefined
    if (session && !listed) return { ok: false, reason: t('reviewSessionGone') }
    await exclude(git, key, '.orca-git-log/')
    let skills: string[] = []
    try {
      skills = await skillsForReview(orca.storage, key)
    } catch (error) {
      // The notes still go, without the skills.
      orca.log(`review skills not read for ${key}: ${errorText(error)}`)
    }
    // Before the threads are read: git takes a while, and an edit saved meanwhile would be marked sent with text the notes file
    // does not have. A note's lines, side and blob never change, so the threads read below get the same marks.
    const uncommitted = working ? await workingThreads(git, await unsentNotes(), blobPairs) : null
    if (uncommitted) reviewed = uncommitted.review
    const projection = uncommitted ?? (await reviewThreads(git, await unsentNotes(), reviewed as HeadReview, blobPairs))
    const outdated = new Set(projection.notes.filter(n => n.outdated).map(n => n.id))
    // An outdated thread sent before goes only on its own; one never sent goes with the others.
    const eligible = new Map(projection.notes.filter(n => !n.outdated || allowOutdated || neverSent(n)).map(n => [n.id, n]))
    // Also before the threads are read: the commit that changed an outdated thread's lines, for the agent.
    const changed = await changedBy(git, [...eligible.values()].filter(n => n.outdated), reviewed.head, blobPairs)
    await still()
    // The threads and their NEW messages as they are now, after the waits above: what the notes file says is what gets marked.
    const notes = (await unsentNotes()).flatMap(n => {
      const at = eligible.get(n.id)
      if (!at) return []
      const file = !at.outdated && reviewed.files.find(f => f.path === at.reviewPath)
      return [file ? { ...n, working: undefined, path: n.side === 'old' ? file.oldPath ?? file.path : file.path, start: at.start, end: at.end, blob: (n.side === 'old' ? file.oldBlob : file.newBlob)!, rev: (n.side === 'old' ? file.from : file.to)! }
        : changed.has(n.id) ? { ...n, changedBy: changed.get(n.id) } : n]
    })
    if (!notes.length) return { ok: false, reason: t('reviewNothing') }
    const review = randomBytes(6).toString('hex')
    const paths = reviewPaths(key, review)
    const guide = reviewGuide(skills)
    const line = reviewPrompt(paths, guidePath(key, guide))
    // Of the repository only its path is in the line, and a chat message holds the same path: one check for both.
    const refusal = promptRefusal(line, same !== null || session?.kind === 'terminal')
    if (refusal) return { ok: false, reason: refusal }
    const message = session?.kind === 'chat' ? chatMessage(notes, paths, guidePath(key, guide), outdated) : line
    const prompt = message.length > MAX_CHAT_TEXT ? line : message
    // Beside the answers an agent opens every file it finds: the notes file is there only when the prompt names it.
    const made = writeReview(key, review, guide, prompt.includes(paths.notes) ? notesFile(notes, paths, outdated) : null)
    if (!made.ok) return { ok: false, reason: made.reason }
    // The messages the notes file marks NEW, with their text: one written or edited since stays unsent.
    const sent = new Map(notes.map((n) => [n.id, unsentOf(n)]))
    // Marked before the launch: a mark that failed after it would leave a running agent and unsent notes, which a second send would give to another agent.
    try {
      await markSent(orca.storage, key, sent, review, Date.now(), same?.agent ?? listed?.agent ?? String(agent))
    } catch (error) {
      removeReview(key, review)
      return { ok: false, reason: t('notesSaveFailed', { error: errorText(error) }) }
    }
    let terminalId = ''
    let notFree = false
    try {
      await still()
      if (same) {
        // Checked as late as possible: the agent may have been given work since the menu opened.
        if (!(await isFree(same))) {
          notFree = true
          throw new Error('not free')
        }
        const { accepted } = (await orca.host.call('terminal.sendText', { terminalId: same.terminalId, text: prompt, enter: true })) as { accepted: boolean }
        if (!accepted) throw new Error('not accepted')
      } else if (session?.kind === 'chat') {
        await sendToChat(cli!, session.id, prompt)
      } else if (session) {
        // Checked as late as possible, as for the earlier agent.
        if (!(await isFree({ terminalId: session.id, agent: listed!.agent }))) {
          notFree = true
          throw new Error('not free')
        }
        const { accepted } = (await orca.host.call('terminal.sendText', { terminalId: session.id, text: prompt, enter: true })) as { accepted: boolean }
        if (!accepted) throw new Error('not accepted')
      } else {
        const launched = (await orca.host.call('agent.launch', { workspaceId: workspace!.id, agent: agent as string, prompt })) as { terminalId?: unknown }
        if (typeof launched?.terminalId === 'string') terminalId = launched.terminalId
      }
    } catch (error) {
      // When the mark cannot be taken off either, the notes stay sent: Send again gives them to a new agent.
      await markUnsent(orca.storage, key, review).catch((cause) => orca.log(`notes left marked sent: ${errorText(cause)}`))
      removeReview(key, review)
      // A terminal that did not take the text is not the one to try again.
      if (same && !notFree) await orca.storage.delete(agentKey(key)).catch((cause) => orca.log(`earlier agent not forgotten: ${errorText(cause)}`))
      orca.panels.post('notes.changed', { root: key })
      if (session) return { ok: false, reason: notFree ? t('reviewSessionBusy') : t('reviewSessionFailed', { error: errorText(error) }) }
      return { ok: false, reason: notFree ? t('reviewPickAgent') : same ? t('reviewSameFailed') : t('reviewLaunchFailed', { error: errorText(error) }) }
    }
    if (named) {
      // The agent runs already. Without its terminal on record the next send asks which agent to use, and an older record must not stay: the next send would go to an older agent.
      try {
        if (!terminalId) throw new Error('Orca gave no terminal')
        await orca.storage.set(agentKey(key), { root: key, terminalId, agent: agent as string })
      } catch (error) {
        orca.log(`agent not recorded for ${key}: ${errorText(error)}`)
        await orca.storage.delete(agentKey(key)).catch((cause) => orca.log(`earlier agent not forgotten: ${errorText(cause)}`))
      }
    }
    orca.panels.post('notes.changed', { root: key })
    return { ok: true, review, to: same ? 'same' : session ? 'session' : 'new' }
  }

  handle('notes.send', async ({ root, ids, agent, branch, head, outdated, target, working }) => {
    const git = await gitFor(root)
    const key = git.root
    if (sending.has(key)) return { ok: false, reason: t('reviewBusy') }
    sending.add(key)
    try {
      return await sendNotes(git, key, ids, agent, branch, head, outdated === true && Array.isArray(ids) && ids.length === 1, target, working === true)
    } catch (error) {
      return { ok: false, reason: errorText(error) }
    } finally {
      sending.delete(key)
    }
  })

  handle('skills.list', async ({ root }) => ({ skills: await listSkills(orca.storage, (await gitFor(root)).root) }))

  handle('skills.set', async ({ root, skills }) => {
    const key = (await gitFor(root)).root
    // A stored skill gone from the disk must not block the other changes.
    const checked = checkSkills(skills, key, await listSkills(orca.storage, key))
    if (checked.ok) await saveSkills(orca.storage, key, checked.skills)
    return checked
  })

  handle('skills.browse', async ({ root, dir }) => browseSkills(typeof dir === 'string' ? dir : '', (await gitFor(root)).root))

  // The Orca CLI field of the To agent menu: Orca's own Settings page is where the setting lives, but hard to find.
  handle('cli.browse', async ({ root, dir }) => browseSkills(typeof dir === 'string' ? dir : '', (await gitFor(root)).root, () => true))

  /** Saves the Orca CLI path typed in the To agent menu, once it names a CLI that can send to a chat. */
  handle('cli.set', async ({ path }) => {
    const named = typeof path === 'string' ? path.trim().slice(0, 1024) : ''
    const cli = named ? orcaCliPath(process.env, process.platform, named) : null
    if (!cli) return { ok: false, reason: t('cliNotFound', { path: named }) }
    const refusal = await chatSendRefusal(cli)
    if (refusal !== null) return { ok: false, reason: t('cliCannotSend', { path: cli, error: refusal }) }
    await orca.settings.set('orcaCliPath', named)
    return { ok: true }
  })

  handle('images.put', async ({ root, upload, index, last, data, name }) => {
    const git = await gitFor(root)
    // Before the file exists, so it never shows in git status.
    if (last === true) await exclude(git, git.root, '.orca-git-log/')
    return uploaded(git.root, putImage(git.root, { upload, index, last, data, name }))
  })

  handle('images.attach', async ({ root, path }) => {
    const git = await gitFor(root)
    if (typeof path !== 'string' || !path.trim() || /[\x00-\x1f\x7f]/.test(path)) return { ok: false, reason: t('imageMissing', { path: String(path).slice(0, 200) }) }
    await exclude(git, git.root, '.orca-git-log/')
    return uploaded(git.root, attachImage(git.root, skillPathAbs(path.trim(), git.root)))
  })

  handle('images.browse', async ({ root, dir }) => browseSkills(typeof dir === 'string' ? dir : '', (await gitFor(root)).root, (name) => /\.(png|jpe?g|gif|webp)$/i.test(name)))

  handle('images.get', async ({ root, id, offset }) => {
    const part = readImage((await gitFor(root)).root, id, offset, 600000)
    return part ? { data: Buffer.from(part.data).toString('base64'), total: part.total } : { data: '', total: 0 }
  })
}

export function deactivate(): void {
  setNotesLog(() => undefined)
  setPlaceLog(() => undefined)
  for (const watcher of watchers.values()) void watcher.then((w) => w?.close())
  watchers.clear()
  watchedBy.clear()
}
