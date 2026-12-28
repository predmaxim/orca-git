import type { ActionRequest, ActionResult, BackupDelete, BackupRequest, BranchAction, BranchActionResult, BranchRef, CommitDetails, CommitRow, LogFilter, HeadReview, PushPlan, PushRequest, RefsResult, RepoInfo, RepoResult, ResetCheck, RevealResult, ReviewNote, ReviewView, RewriteKind, SelectionFile, WorkspaceChoice } from '../shared/protocol.ts'
import { api, copyText, errorMessage, orca, timedOut } from './api.ts'
import { backupBlock, suggestBackupName, type BackupBlock } from './backup.ts'
import { lateResults } from './late.ts'
import { buildFileTree, orderedFiles, type FileNode } from '../shared/filetree.ts'
import { REVIEW_CHAIN } from '../shared/notes.ts'
import { dirPaths, renderFileTree } from './filetree.ts'
import { renderBranches } from './branches.ts'
import { renderCommitList, renderPlaceholder } from './details.ts'
import { askCheckout, askName, askPatch, askRebasePlan, askReset, busy, confirm, dialog, editMessage, forcePushWarning, overwrittenWarning, pushDialog, pushedWarning } from './dialogs.ts'
import { append, h, icon, setAction } from './dom.ts'
import { createFilterBar } from './filters.ts'
import { KEYS, withKey, type KeyScope } from './keys.ts'
import { branchFilter, reachableFrom, refLabels, relativeDate, fullDate, shortHash } from './format.ts'
import { computeGraph, graphSvg, NARROW_LANE_WIDTH, ROW_HEIGHT, TWO_LINE_NODE_Y, type GraphRow } from './graph.ts'
import { showMenu, type MenuEntry } from './menu.ts'
import { mountPanelKeys } from './panelkeys.ts'
import { readView, writeView, type FileSearch, type PanelView } from './panelview.ts'
import { mountChanges } from './changes.ts'
import { createColumn, normalizeSections, type SectionId, type SectionPrefs } from './sections.ts'
import { pickLocale, setLocale, t, type MessageKey } from '../shared/i18n.ts'

setLocale(pickLocale(orca.locale))

const PREFS_KEY = 'git-log.prefs.panel'

interface Prefs {
  regex: boolean
  matchCase: boolean
  sections: SectionPrefs
  collapsed: string[]
  /** The sections that show their files in folders. */
  folders: { files: boolean; changes: boolean }
  /** Workspace picked by the user, keyed by the ids of the same-named workspaces it was picked among. */
  picked: Record<string, string>
}

const stored = (() => {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}')
  } catch {
    return {}
  }
})()
// Only the known fields, checked: a broken value must not stop the panel, and old keys are not saved back.
const prefs: Prefs = {
  regex: stored?.regex === true,
  matchCase: stored?.matchCase === true,
  collapsed: Array.isArray(stored?.collapsed) ? stored.collapsed.filter((id: unknown) => typeof id === 'string') : ['tags'],
  folders: { files: stored?.folders?.files !== false, changes: stored?.folders?.changes === true },
  picked: stored?.picked && typeof stored.picked === 'object' && !Array.isArray(stored.picked) ? stored.picked : {},
  sections: normalizeSections(stored?.sections)
}
const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))

// ---------- State ----------

let repo: RepoInfo | null = null
let reviewing = false
let modeBusy = false
let reviewBranch: string | undefined
let snapshot: HeadReview | null = null
let reviewHashes = new Set<string>()
/** The commit or run the review shows; null: the whole branch. */
let reviewView: ReviewView | null = null
/** The branch when the view was picked: commits it has since are new to the view. */
let viewBase: { head: string; hashes: Set<string> } | null = null
/** The view the Diff tab last took from a refresh; a view it refused (the agent committed first) is sent again on the next HEAD. */
let tabView: ReviewView | undefined
/** The tab has not been sent the view picked or kept through an error: the next loaded snapshot sends it, whichever load wins. */
let tabBehind = false
/** The commits of the view the files are of, framed in the log. */
let viewHashes = new Set<string>()
let reviewDrafts = new Set<string>()
let reviewSections = normalizeSections(null)
const activeSections = () => reviewing ? reviewSections : prefs.sections
let refs: RefsResult | null = null
let rows: CommitRow[] = []
let graph: GraphRow[] = []
let reachable = new Set<string>()
/** First-parent chain from HEAD within the loaded rows, newest first. */
let mainline: CommitRow[] = []
let indexByHash = new Map<string, number>()
let hasMore = false
let loading = false
let loadToken = 0
let loadError: string | null = null
let choices: WorkspaceChoice[] = []
let filter: LogFilter = {}
const selected = new Set<string>()
/** A fresh frame has no log rows yet. Keep the saved selection until its rows arrive or the user makes a new choice. */
let pendingView: PanelView | null = null
let anchor = -1
let cursor = -1
const collapsed = new Set(prefs.collapsed)

const isFiltered = () =>
  Boolean(filter.text?.trim() || filter.users?.length || filter.since || filter.until || filter.paths?.length)

// ---------- Layout ----------

const app = document.getElementById('app')!

function searchRow(placeholder: MessageKey, label = placeholder) {
  const input = h('input', { placeholder: t(placeholder), spellcheck: false, 'aria-label': t(label) })
  const regex = h('button', { class: 'toggle', title: withKey(t('regexTip'), 'regex'), 'aria-pressed': 'false' }, '.*')
  const matchCase = h('button', { class: 'toggle', title: withKey(t('matchCaseTip'), 'matchCase'), 'aria-pressed': 'false' }, 'Cc')
  return { input, regex, matchCase, row: h('div', { class: 'search-row' }, h('label', { class: 'search' }, icon('search'), input, regex, matchCase)) }
}

function setSearchToggle(button: HTMLButtonElement, enabled: boolean): void {
  button.classList.toggle('on', enabled)
  button.setAttribute('aria-pressed', String(enabled))
}

const { input: searchInput, regex: regexToggle, matchCase: caseToggle, row: commitSearchRow } = searchRow('searchPlaceholder', 'searchAria')
const filesSearch = searchRow('searchFiles')
const refreshButton = h('button', { class: 'tool', title: withKey(t('refresh'), 'refresh'), 'aria-label': t('refresh') }, icon('refresh'))
const reviewButton = h('button', { class: 'tool review-toggle', title: t('reviewModeButton'), 'aria-label': t('reviewModeButton'), 'aria-pressed': 'false' }, t('reviewModeButton'))
const fetchButton = h('button', { class: 'tool', title: withKey(t('fetch'), 'fetch'), 'aria-label': t('fetch') }, icon('down'))
const pushButton = h('button', { class: 'tool', title: withKey(t('push'), 'push'), 'aria-label': t('push') }, icon('up'))

const filterBar = createFilterBar({
  get filter() {
    return filter
  },
  get refs() {
    return refs
  },
  apply: (change) => applyFilter(change),
  focusList: () => viewport.focus()
})

const headState = h('div', { class: 'head-state' })
const toolbar = h('div', { class: 'toolbar' }, headState, reviewButton, refreshButton, fetchButton, pushButton)
// The search takes the full width of the commits; the filters get their own row under it.
const filterRow = h('div', { class: 'toolbar filters' }, ...filterBar.elements)

const bannerText = h('div', { class: 'text' })
const bannerActions = h('div', { style: 'display:flex;gap:12px' })
const banner = h(
  'div',
  { class: 'banner', role: 'status' },
  bannerText,
  bannerActions,
  h('button', { class: 'tool', title: t('dismiss'), 'aria-label': t('dismiss'), onclick: () => hideBanner() }, icon('close'))
)

const treeSearch = h('input', { class: 'field tree-search', placeholder: t('searchBranches'), spellcheck: false }) as HTMLInputElement
const tree = h('div', { class: 'tree' })

const header = h(
  'div',
  { class: 'header columns' },
  h('div', { class: 'subject' }, t('colSubject')),
  h('div', { class: 'author' }, t('colAuthor')),
  h('div', { class: 'date' }, t('colDate')),
  h('div', { class: 'hash' }, t('colHash'))
)
const sizer = h('div', { class: 'sizer' })
const viewport = h('div', { class: 'viewport', tabindex: 0, role: 'grid', 'aria-multiselectable': 'true' }, sizer)
const empty = h('div', { class: 'empty' })
const logPane = h('section', { class: 'pane log' }, header, viewport, empty)

const column = createColumn(['branches', 'changes', 'commits', 'files', 'details'], prefs.sections, onSections)
column.section('branches').body.append(treeSearch, tree)
column.section('commits').body.append(commitSearchRow, filterRow, logPane)
const filesSection = column.section('files')
const filesPane = h('div', { class: 'sec-body' })
filesSection.body.append(filesSearch.row, filesPane)
const discussionsButton = h('button', {
  class: 'tool', title: t('reviewPanelNotes'), 'aria-label': t('reviewPanelNotes'), hidden: true,
  onclick: () => {
    const root = repo?.root
    if (root && reviewing) void openTab(() => api.openReviewDiff(root, undefined, undefined, snapshot?.branch, viewOf(snapshot)))
  }
}, icon('note'))
const wholeButton = h('button', {
  class: 'tool', title: t('reviewWholeBranchTip'), 'aria-label': t('reviewWholeBranch'), hidden: true, onclick: () => setReviewView(null)
}, icon('branch'))
// Above the tree, not in its body: renderFileTree replaces the body's children with the tree.
const newCommits = h('div', { class: 'banner info review-new', role: 'status' })
filesSection.body.before(newCommits)
const foldButton = h('button', { class: 'tool', onclick: () => setAllFolders() })
const foldersButton = h('button', {
  class: 'tool', onclick: () => {
    prefs.folders.files = !prefs.folders.files
    savePrefs()
    syncFolderButtons()
    if (!selectionFiles.length) return
    drawFiles()
    filesPane.querySelector('.ft-row.current')?.scrollIntoView({ block: 'nearest' })
  }
})
filesSection.header.append(wholeButton, discussionsButton, foldButton, foldersButton)
renderFilesNote(t('filesPlaceholder'))
const detailsPane = column.section('details').body
const changes = mountChanges(column.section('changes'), {
  root: () => repo?.root ?? null,
  folded: () => activeSections().collapsed.changes,
  run: (button, call, show) => networkRun(button, call, show),
  report: (root, result) => showNetworkResult(root, result),
  open: (root, path) => void openTab(() => api.changesOpen(root, path, prefs.folders.changes)),
  folders: () => prefs.folders.changes,
  setFolders: (on) => {
    prefs.folders.changes = on
    savePrefs()
  }
})

app.append(toolbar, banner, column.element)

function onSections(): void {
  if (!reviewing) savePrefs()
  if (detailsStale) updateDetails()
  changes.unfolded()
}

const TWO_LINE_BELOW = 520
const NARROW_ROW_ESTIMATE = 53
let narrow = false
let narrowWidth = 0
let narrowHeights = new WeakMap<CommitRow, number>()
let rowOffsets = [0]
let pendingScroll: ({ index: number; commit: CommitRow } & ({ offset: number } | { reveal: boolean })) | null = null

function rowTop(index: number): number {
  return narrow ? rowOffsets[index] ?? rowOffsets[rowOffsets.length - 1] : index * ROW_HEIGHT
}

function rowAt(top: number): number {
  if (!narrow) return Math.max(0, Math.floor(top / ROW_HEIGHT))
  let first = 0
  let last = rows.length
  while (first < last) {
    const middle = Math.ceil((first + last) / 2)
    if (rowOffsets[middle] <= top) first = middle
    else last = middle - 1
  }
  return first
}

function updateRowOffsets(): void {
  if (!narrow) return
  rowOffsets = [0]
  let top = 0
  for (const row of rows) {
    top += narrowHeights.get(row) ?? NARROW_ROW_ESTIMATE
    rowOffsets.push(top)
  }
}

function sizeLog(): void {
  sizer.style.height = `${rowTop(rows.length) + (hasMore ? ROW_HEIGHT : 0)}px`
}

function restoreScroll(index: number, offset: number): void {
  const top = rowTop(index)
  viewport.scrollTop = top + Math.min(offset, Math.max(0, rowTop(index + 1) - top - 1))
}

function restoreAfterLayout(index: number, offset: number): void {
  sizeLog()
  restoreScroll(index, offset)
  const commit = rows[index]
  // The estimated row may be shorter than the measured row, so restore the offset again once it is drawn.
  pendingScroll = narrow && commit ? { index, commit, offset } : null
}

function fitRows(fontChanged = false): void {
  // offsetWidth includes the scrollbar, so the mode never changes the measured width; the gap is hysteresis.
  const width = viewport.offsetWidth
  if (!width) return
  const next = width < TWO_LINE_BELOW + (narrow ? 20 : 0)
  if (next !== narrow || (next && (fontChanged || narrowWidth !== viewport.clientWidth))) {
    const index = rowAt(viewport.scrollTop)
    const offset = viewport.scrollTop - rowTop(index)
    narrow = next
    logPane.classList.toggle('two-line', narrow)
    narrowWidth = viewport.clientWidth
    narrowHeights = new WeakMap()
    updateRowOffsets()
    restoreAfterLayout(index, offset)
  }
  renderRows()
}
// Hiding the header resizes the viewport, so apply on the next frame to avoid a resize loop.
new ResizeObserver(() => requestAnimationFrame(() => fitRows())).observe(viewport)
document.fonts.addEventListener('loadingdone', () => fitRows(true))

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))

// ---------- Banner ----------

let bannerTimer: ReturnType<typeof setTimeout> | undefined

/** What the banner shows now, to bring back after a key's notice covers it; null when hidden. */
let shownBanner: Parameters<typeof showBanner> | null = null

function showBanner(text: string, kind: 'success' | 'error' | 'info', actions: { label: string; run: () => void }[] = [], sticky = false): void {
  shownBanner = [text, kind, actions, sticky]
  clearTimeout(bannerTimer)
  banner.className = `banner show ${kind}`
  bannerText.textContent = text
  bannerActions.replaceChildren(
    ...actions.map((a) =>
      h(
        'button',
        {
          class: 'link',
          onclick: () => {
            hideBanner()
            a.run()
          }
        },
        a.label
      )
    )
  )
  if (!sticky) bannerTimer = setTimeout(hideBanner, kind === 'error' ? 60_000 : actions.length ? 15_000 : 6_000)
}

/**
 * A key's notice (why a letter did nothing). It covers an error, an Undo or a stash name only for a moment: that
 * banner comes back after it.
 */
function showNotice(text: string): void {
  const covered = shownBanner && (shownBanner[1] === 'error' || shownBanner[3] || shownBanner[2]?.length) ? shownBanner : null
  showBanner(text, 'info')
  if (!covered) return
  // A second notice covers the same banner, not the first notice.
  shownBanner = covered
  clearTimeout(bannerTimer)
  bannerTimer = setTimeout(() => showBanner(...covered), 3000)
}

function hideBanner(): void {
  shownBanner = null
  clearTimeout(bannerTimer)
  banner.className = 'banner'
  if (repo?.operation) showOperationBanner()
}

const operationText = (info: RepoInfo) => (info.autostashOnly ? t('autostashStuck') : t(info.todoOnly ? 'opTodoLeft' : 'operationBanner', { operation: info.operation ?? '' }))

/** The banner of the stopped operation of the repository being left goes with it. */
function leaveOperation(): void {
  if (!repo?.operation || shownBanner?.[0] !== operationText(repo)) return
  repo = null
  hideBanner()
}

function showOperationBanner(): void {
  if (!repo?.operation) return
  showBanner(operationText(repo), 'info', [], true)
}

// ---------- Rows ----------

function recompute(): void {
  indexByHash = new Map(rows.map((row, i) => [row.hash, i]))
  graph = computeGraph(rows, isFiltered())
  updateRowOffsets()
  reachable = reachableFrom(repo?.head.hash ?? null, rows)
  mainline = []
  for (let i = indexByHash.get(repo?.head.hash ?? ''); i !== undefined; i = indexByHash.get(rows[i].parents[0] ?? '')) {
    mainline.push(rows[i])
  }
  // The new-commit banner takes the commit's subject from the rows.
  renderViewBar()
}

/** Why the selection can't be rewritten by a rebase from HEAD (mirrors the worker's checks), if it can't. */
function rewriteBlocker(hashes: string[], fixupParent: boolean): string | undefined {
  if (isFiltered()) return undefined
  const position = new Map(mainline.map((row, i) => [row.hash, i]))
  let oldest = -1
  for (const hash of hashes) {
    const i = position.get(hash)
    if (i === undefined) {
      return reachable.has(hash)
        ? t('rewriteMergedBranch')
        : t('rewriteOnlyCurrent')
    }
    oldest = Math.max(oldest, i)
  }
  if (fixupParent) oldest++
  const merge = mainline.slice(0, oldest + 1).find((row) => row.parents.length > 1)
  if (merge) return t('rewriteAcrossMerge', { hash: shortHash(merge.hash) })
  return undefined
}

function renderEmpty(): void {
  renderHead()
  let text = ''
  let retry = false
  if (!repo) text = loadError ?? t('diffLoading')
  else if (loadError) {
    text = loadError
    retry = true
  } else if (!rows.length) text = loading ? t('diffLoading') : isFiltered() || filter.branches?.length ? t('noCommitsMatch') : t('noCommitsYet')
  empty.style.display = text ? '' : 'none'
  if (!repo && choices.length) {
    empty.replaceChildren(
      h('div', {}, text),
      h(
        'div',
        { class: 'choices' },
        ...choices.map((choice) =>
          h(
            'button',
            { class: 'choice', title: choice.path, onclick: () => pick(choice) },
            h('span', { class: 'choice-path' }, h('bdi', { dir: 'ltr' }, choice.path)),
            choice.branch ? h('span', { class: 'choice-branch' }, choice.branch) : ''
          )
        )
      )
    )
    return
  }
  empty.replaceChildren(text, retry ? h('button', { class: 'btn', onclick: () => void refreshAll() }, t('retry')) : '')
}

const choiceKey = (list: WorkspaceChoice[]) => list.map((c) => c.id).sort().join('|')

function pick(choice: WorkspaceChoice): void {
  prefs.picked[choiceKey(choices)] = choice.id
  savePrefs()
  void start()
}

function rowGraph(index: number, head: boolean, dim: boolean, height = ROW_HEIGHT): string {
  return graphSvg(graph[index], {
    head, dim, height,
    merge: rows[index].parents.length > 1,
    ...(narrow ? { nodeY: TWO_LINE_NODE_Y, laneWidth: NARROW_LANE_WIDTH } : {})
  })
}

function rowElement(index: number): HTMLElement {
  const commit = rows[index]
  const isHead = commit.hash === repo?.head.hash
  const dim = !isFiltered() && reachable.size > 0 && !reachable.has(commit.hash)
  const labels = refLabels(commit.refs, repo?.head.branch ?? null)
  const subject = h('div', { class: 'cell subject' })
  // Reserve the lanes' width while the narrow row lays out its text and sets its own height.
  if (narrow) subject.append(h('div', { class: 'graph', style: `width:${graph[index].width * NARROW_LANE_WIDTH}px` }))
  else subject.innerHTML = rowGraph(index, isHead, dim)
  const line = narrow ? h('div', { class: 'line' }) : subject
  if (narrow) subject.append(h('div', { class: 'stack' }, line, h('div', { class: 'meta' }, `${commit.author} \u00b7 ${relativeDate(commit.authorTime)}`)))
  line.append(h('span', { class: 'text', title: narrow ? commit.subject : undefined }, commit.subject))
  if (labels.length) {
    line.append(
      h(
        'span',
        { class: 'refs' },
        ...labels.map((label) =>
          h(
            'span',
            { class: `ref ${label.kind}${label.current ? ' current' : ''}`, title: label.refs.join(', ') },
            icon(label.kind === 'tag' ? 'tag' : label.current ? 'star' : 'branch'),
            h('span', null, label.text)
          )
        )
      )
    )
  }
  const committerDiffers = commit.committer !== commit.author
  return h(
    'div',
    {
      class: `row ${narrow ? 'two' : 'columns'}${(reviewing ? viewHashes : selected).has(commit.hash) ? ' selected' : ''}${reviewing && reviewHashes.has(commit.hash) ? ' in-review' : ''}${dim ? ' dim' : ''}${isHead ? ' head' : ''}${index === Math.max(cursor, 0) ? ' cursor' : ''}`,
      style: `top:${rowTop(index)}px`,
      dataset: { index: String(index) },
      role: 'row',
      // In review the branch's commits carry a bar; the ones the files are of are the selection, as in the journal.
      'aria-selected': String((reviewing ? viewHashes : selected).has(commit.hash))
    },
    subject,
    ...(narrow ? [] : [h(
      'div',
      {
        class: `cell author${refs?.me && commit.author === refs.me ? ' me' : ''}`,
        title: `${commit.author} <${commit.email}>${committerDiffers ? `\n${t('authorCommittedBy', { name: commit.committer })}` : ''}`
      },
      commit.author + (committerDiffers ? '*' : '')
    ),
    h('div', { class: 'cell date', title: fullDate(commit.authorTime) }, relativeDate(commit.authorTime)),
    h('div', { class: 'cell hash mono', title: commit.hash }, shortHash(commit.hash))])
  )
}

let renderQueued = false
function renderRows(): void {
  if (renderQueued) return
  renderQueued = true
  requestAnimationFrame(() => {
    renderQueued = false
    const top = viewport.scrollTop
    const height = viewport.clientHeight || 600
    const visible = rowAt(top)
    const first = Math.max(0, visible - 10)
    const last = Math.min(rows.length, rowAt(top + height) + 11)
    const children = Array.from({ length: last - first }, (_, i) => rowElement(first + i))
    sizeLog()
    sizer.replaceChildren(...children)
    if (narrow && viewport.clientWidth && children.length) {
      const offset = top - rowTop(visible)
      // Read all browser heights before writing the corrected positions and graph geometry.
      const heights = children.map((row) => row.getBoundingClientRect().height)
      let changed = false
      heights.forEach((height, i) => {
        const commit = rows[first + i]
        if ((narrowHeights.get(commit) ?? NARROW_ROW_ESTIMATE) !== height) changed = true
        narrowHeights.set(commit, height)
      })
      if (changed) {
        updateRowOffsets()
        sizeLog()
      }
      children.forEach((row, i) => {
        const index = first + i
        row.style.top = `${rowTop(index)}px`
        row.querySelector('.graph')!.outerHTML = rowGraph(index, row.classList.contains('head'), row.classList.contains('dim'), heights[i])
      })
      if (changed) restoreScroll(visible, offset)
    }
    if (hasMore && last >= rows.length) {
      sizer.append(h('div', { class: 'loading-more', style: `top:${rowTop(rows.length)}px` }, icon('loader', 'spin')))
    }
    const target = pendingScroll
    pendingScroll = null
    if (target && rows[target.index] === target.commit) {
      if ('offset' in target) restoreScroll(target.index, target.offset)
      else alignRow(target.index, target.reveal)
    }
    renderEmpty()
    if (hasMore && !loading && !loadError && last >= rows.length - 40) void loadMore()
  })
}

viewport.addEventListener('scroll', renderRows, { passive: true })

// ---------- Loading ----------

function rememberView(): void {
  if (!repo) return
  const hashes = pendingView?.hashes ?? selectedHashes()
  const scroller = filesPane.querySelector('.ft')
  // A toggle or workspace switch can arrive before the debounced search reached the log.
  const text = searchInput.value.trim()
  writeView(repo.root, {
    filter: { ...filter, text: text || undefined },
    fileSearch: { ...fileQuery, text: filesSearch.input.value.trim() || undefined },
    hashes,
    anchor: pendingView ? pendingView.anchor : rows[anchor]?.hash ?? null,
    cursor: pendingView ? pendingView.cursor : rows[cursor]?.hash ?? null,
    depth: pendingView?.depth ?? hashes.reduce((n, hash) => Math.max(n, (indexByHash.get(hash) ?? -1) + 1), 0),
    file: currentFile,
    scroll: filesRestore?.scroll ?? (fileQuery.text ? filesScrollBeforeSearch : scroller?.scrollTop ?? 0),
    closedFolders: filesRestore?.closedFolders ?? (fileTree.length ? dirPaths(fileTree).filter((path) => !openFolders.has(path)) : undefined),
    ...(reviewing && reviewView ? { view: reviewView } : {})
  }, reviewBranch)
}

async function reloadLog(keepCount = false): Promise<void> {
  if (!repo) return
  const token = ++loadToken
  loading = true
  loadError = null
  if (!keepCount) {
    rows = []
    recompute()
  }
  renderRows()
  const root = repo.root
  // A refresh reloads as many rows as were shown, in pages: a worker answer holds at most 2000.
  const restore = pendingView
  const refreshCount = keepCount ? rows.length : 0
  const hint = Math.max(refreshCount, restore?.depth ?? 0)
  let anchorHash: string | undefined
  let cursorHash: string | undefined
  let firstVisible: { hash: string; offset: number } | undefined
  try {
    let page = await api.page(root, filter, 0, hint > 300 ? Math.min(hint, 2000) : undefined)
    if (token !== loadToken) return
    let next = page.commits
    let more = page.hasMore
    const known = new Set(next.map((r) => r.hash))
    const located = new Set<string>()
    let depth = 0
    while (token === loadToken && more) {
      const restoring = restore && pendingView === restore
      const want = Math.max(refreshCount, restoring || keepCount ? depth : 0)
      if (next.length >= want) {
        const wanted = restoring ? restore.hashes : keepCount ? selected : []
        const missing = [...wanted].filter((hash) => !known.has(hash) && !located.has(hash))
        if (!missing.length) break
        // Keep the first page usable while git looks for a saved SHA. A refresh keeps its old rows until it can replace them.
        if (restoring && !keepCount) {
          rows = next
          hasMore = more
          recompute()
          renderRows()
        }
        for (const hash of missing) located.add(hash)
        depth = await api.selectionDepth(root, filter, next.length, missing)
        continue
      }
      page = await api.page(root, filter, next.length, Math.min(2000, want - next.length))
      const added = page.commits.filter((c) => !known.has(c.hash))
      more = page.hasMore && page.commits.length > 0
      // New commits above moved the page onto rows already read: the rest comes with scrolling, as loadMore reads it.
      if (!added.length) break
      for (const row of added) known.add(row.hash)
      next = next.concat(added)
    }
    if (token !== loadToken) return
    anchorHash = rows[anchor]?.hash
    cursorHash = rows[cursor]?.hash
    if (keepCount && narrow) {
      const top = viewport.scrollTop
      const index = rowAt(top)
      const commit = rows[index]
      if (commit) firstVisible = { hash: commit.hash, offset: top - rowTop(index) }
    }
    rows = next
    hasMore = more
  } catch (error) {
    if (token !== loadToken) return
    // A failed refresh keeps the rows it would have replaced: a moment old, they still say more than an empty list.
    if (keepCount && rows.length && !restore) showBanner(t('refreshFailed', { error: errorMessage(error) }), 'error')
    else {
      rows = []
      hasMore = false
      loadError = errorMessage(error)
    }
  }
  loading = false
  recompute()
  if (firstVisible) {
    const index = indexByHash.get(firstVisible.hash)
    if (index !== undefined) restoreAfterLayout(index, firstVisible.offset)
  }
  if (restore && pendingView === restore) {
    if (!loadError) {
      pendingView = null
      selected.clear()
      for (const hash of restore.hashes) if (indexByHash.has(hash)) selected.add(hash)
      const first = selectedHashes()[0]
      cursor = indexByHash.get(restore.cursor ?? '') ?? indexByHash.get(first) ?? -1
      anchor = indexByHash.get(restore.anchor ?? '') ?? cursor
      if (cursor >= 0) ensureVisible(cursor)
      if (!reviewing) updateFiles(true, restore)
      rememberView()
    }
    renderRows()
    updateDetails()
    return
  }
  const before = selected.size
  for (const hash of [...selected]) if (!indexByHash.has(hash)) selected.delete(hash)
  cursor = indexByHash.get(cursorHash ?? '') ?? indexByHash.get(selectedHashes()[0]) ?? -1
  anchor = anchorHash !== undefined ? (indexByHash.get(anchorHash) ?? cursor) : anchor >= rows.length ? cursor : anchor
  renderRows()
  if (selected.size !== before) {
    if (!reviewing) updateFiles()
    if (!loadError) rememberView()
  }
  updateDetails()
}

/** The page being fetched, so a second caller waits for it instead of returning at once. */
let pageLoad: Promise<void> | null = null

function loadMore(): Promise<void> {
  if (loading) return pageLoad ?? filterReload
  if (!repo || !hasMore) return Promise.resolve()
  const load = loadPage().finally(() => {
    if (pageLoad === load) pageLoad = null
  })
  pageLoad = load
  return load
}

/** Pages in rows until `done()`, the log ends or 10 000 rows are loaded; stops when a page changes nothing. */
async function loadUntil(done: () => boolean): Promise<void> {
  await filterReload
  while (!done() && hasMore && rows.length < 10_000) {
    const token = loadToken
    const before = rows.length
    await loadMore()
    if (token !== loadToken) await filterReload // a reload replaced the list; start over on the new one
    else if (rows.length === before && hasMore) return
  }
}

async function loadPage(): Promise<void> {
  if (!repo) return
  const token = loadToken
  loading = true
  try {
    const page = await api.page(repo.root, filter, rows.length)
    if (token !== loadToken) return
    const known = new Set(rows.map((r) => r.hash))
    rows = rows.concat(page.commits.filter((c) => !known.has(c.hash)))
    hasMore = page.hasMore && page.commits.length > 0
  } catch (error) {
    if (token !== loadToken) return
    hasMore = false
    showBanner(t('loadMoreFailed', { error: errorMessage(error) }), 'error')
  } finally {
    if (token === loadToken) loading = false
  }
  recompute()
  renderRows()
}

let refsToken = 0
async function loadRefs(): Promise<void> {
  if (!repo) return
  const root = repo.root
  const token = ++refsToken
  // A newer load, or a switch to another repository, makes an answer stale: its HEAD is not the shown repository's.
  try {
    const next = await api.refs(root)
    if (token !== refsToken || repo?.root !== root) return
    pruneFilter(refs, next)
    refs = next
    repo.head = next.head
  } catch (error) {
    if (token !== refsToken || repo?.root !== root) return
    // The branches shown stay: setRepo clears them for another repository.
    showBanner(t('refsFailed', { error: errorMessage(error) }), 'error')
  }
  renderTree()
  filterBar.update()
}

/**
 * A branch filter on refs deleted or pruned elsewhere would fail every reload: refs `before` had and `after` has not leave
 * it, and HEAD takes the place of the last one. A ref the panel itself just named (a rename) is in neither and stays.
 */
function pruneFilter(before: RefsResult | null, after: RefsResult): void {
  const all = (refs: RefsResult) => new Set([...refs.locals, ...refs.remotes, ...refs.tags].map((ref) => ref.full))
  const had = before ? all(before) : null
  const has = all(after)
  const branches = filter.branches ?? []
  const kept = branches.filter((ref) => ref === 'HEAD' || has.has(ref) || (had && !had.has(ref)))
  if (kept.length < branches.length) applyFilter({ branches: kept.length || !after.head.hash ? kept : ['HEAD'] }, true)
}

let refreshing: Promise<void> | null = null
let refreshNext: Promise<void> | null = null
/** Reloads the shown repository. Asked for while a reload runs, it runs once more after it: that one may have read a change half done. */
async function refreshAll(): Promise<void> {
  if (refreshing) {
    refreshNext ??= refreshing.catch(() => undefined).then(() => {
      refreshNext = null
      return refreshAll()
    })
    return refreshNext
  }
  refreshing = (async () => {
    if (!repo) return start()
    const root = repo.root
    void changes.load()
    let result: RepoResult
    try {
      result = await api.resolve(root)
    } catch (error) {
      // The worker did not answer (a timeout, too many requests): the repository is still there, and so are its rows.
      if (repo?.root === root) showBanner(t('refreshFailed', { error: errorMessage(error) }), 'error')
      return
    }
    // A workspace switch replaced the repository meanwhile: this answer is about the one it left.
    if (repo?.root !== root) return
    if (!result.ok) {
      loadError = result.reason
      renderEmpty()
      return
    }
    const wasOperation = repo.operation
    repo = { ...result.repo, workspaceId: repo.workspaceId }
    if (repo.operation) showOperationBanner()
    else if (wasOperation) hideBanner()
    if (reviewing && reviewBranch !== (repo.head.branch ?? 'HEAD')) {
      rememberView()
      setRepo(repo, true)
      return filterReload
    }
    // Branches first: one gone from the branch filter leaves it (pruneFilter, which reloads for what is left), then the log.
    // A jump waits for both, so it lands on the refreshed rows.
    const before = filter
    const reload = loadRefs().then(() => (filter === before && repo?.root === root ? reloadLog(true) : filterReload))
    filterReload = reload
    if (reviewing) await loadReviewFiles()
    await reload
  })().finally(() => (refreshing = null))
  return refreshing
}

let changeTimer: ReturnType<typeof setTimeout> | undefined
const scheduleRefresh = (delay = 200) => {
  clearTimeout(changeTimer)
  changeTimer = setTimeout(() => void refreshAll(), delay)
}

function setRepo(next: RepoInfo, reset = false, requestedCommit = false): void {
  const same = repo?.root === next.root
  if (!same) {
    ++revealGen
    leaveOperation()
  }
  repo = next
  loadError = null
  if (!same || reset) {
    // The old repository's branches would lend the new HEAD their upstream counts until loadRefs answers.
    refs = null
    selected.clear()
    detailsKey = ''
    detailsCache.clear()
    anchor = cursor = -1
    ++filesToken
    ++notesToken
    snapshot = null
    reviewHashes.clear()
    reviewDrafts.clear()
    repoNotes = []
    reviewBranch = reviewing ? next.head.branch ?? 'HEAD' : undefined
    // Clear the previous tree before restoring the new root or mode.
    selectionFiles = []
    fileTree = []
    fileSearchResults = undefined
    currentFile = null
    renderFilesNote(t(reviewing ? 'diffLoading' : 'filesPlaceholder'))
    filesSection.setSummary('')
    // Workflow explicitly opens a commit on HEAD or any branch, independent of a saved search.
    pendingView = requestedCommit ? null : readView(next.root, reviewBranch)
    filesRestore = pendingView ?? undefined
    reviewView = reviewing ? pendingView?.view ?? null : null
    viewBase = null
    tabBehind = false
    viewHashes.clear()
    renderViewBar()
    filter = pendingView ? { ...pendingView.filter } : { branches: ['HEAD'] }
    for (const key of ['regex', 'matchCase'] as const) {
      if (!reviewing || !pendingView) {
        if (prefs[key]) filter[key] = true
        else delete filter[key]
      }
    }
    setSearchToggle(regexToggle, Boolean(filter.regex))
    setSearchToggle(caseToggle, Boolean(filter.matchCase))
    cancelCommitSearch()
    searchInput.value = filter.text ?? ''
    cancelFileSearch()
    fileQuery = pendingView?.fileSearch ?? {}
    filesSearch.input.value = fileQuery.text ?? ''
    filesSearch.input.removeAttribute('aria-invalid')
    setSearchToggle(filesSearch.regex, Boolean(fileQuery.regex))
    setSearchToggle(filesSearch.matchCase, Boolean(fileQuery.matchCase))
    filesScrollBeforeSearch = pendingView?.scroll ?? 0
    treeSearch.value = ''
    revealed = null
    currentFile = pendingView?.file ?? null
    filterBar.update()
    renderTree()
    updateDetails()
    viewport.scrollTop = 0
    document.title = t('docTitle', { name: next.name })
    void api.watch(next.root).catch(() => undefined)
  }
  void changes.load()
  if (next.operation) showOperationBanner()
  void loadRefs()
  filterReload = reloadLog(same && !reset)
  if (reviewing && (!same || reset)) filesLoad = loadReviewFiles()
}

/** Counts start() calls: a quick second switch can be answered before the first. */
let startGen = 0
/**
 * The worker's answer to taking the commit to reveal, shared by the start()s that run meanwhile: a start that overtakes the one
 * that asked (a focus) shows its commit. The start still the latest when it ends lets it go, so a later start asks anew.
 */
let takingReveal: Promise<RevealResult | null> | null = null
async function start(): Promise<void> {
  const mine = ++startGen
  let taking: Promise<RevealResult | null> | undefined
  try {
    // A commit another program asked to show (the Workflow plugin): its repository, with the commit selected.
    taking = takingReveal ??= api.revealTake().catch(() => null)
    const reveal = await taking
    // Nothing to show: a start from now on asks again, for a commit asked for meanwhile.
    if (!reveal && takingReveal === taking) takingReveal = null
    if (mine !== startGen) return
    if (reveal) {
      choices = []
      const root = reveal.repo.root
      // Review on and the commit in its branch: review stays, on the view of the commit.
      let inReview = false
      if (reveal.parent) {
        try {
          inReview = (await api.reviewMode(root)).active && (await api.reviewSnapshot(root)).hashes.includes(reveal.hash)
        } catch {
          // The branch cannot be reviewed now: the journal shows the commit.
        }
        if (mine !== startGen) return
      }
      if (inReview && reveal.parent) {
        const reset = !reviewing || repo?.root !== root || reviewBranch !== (reveal.repo.head.branch ?? 'HEAD')
        if (reset) {
          rememberView()
          setModeLayout(true)
        }
        setRepo(reveal.repo, reset, true)
        setReviewView({ from: reveal.parent, to: reveal.hash })
        if (activeSections().collapsed.commits) column.section('commits').header.click()
        return void revealCommit(reveal.hash)
      }
      await api.reviewMode(root, false)
      if (mine !== startGen) return
      if (reviewing) rememberView()
      setModeLayout(false)
      setRepo(reveal.repo, true, true)
      return void revealCommit(reveal.hash)
    }
    let result: RepoResult = await api.resolve()
    if (!result.ok && result.choices?.length) {
      const saved = prefs.picked[choiceKey(result.choices)]
      if (saved && result.choices.some((c) => c.id === saved)) result = await api.resolve(undefined, saved)
    }
    if (mine !== startGen) return
    choices = !result.ok ? (result.choices ?? []) : []
    if (result.ok) {
      const mode = await api.reviewMode(result.repo.root)
      if (mine !== startGen) return
      const reset = reviewing !== mode.active || (reviewing && reviewBranch !== (result.repo.head.branch ?? 'HEAD'))
      if (repo?.root !== result.repo.root || reset) rememberView()
      setModeLayout(mode.active)
      setRepo(result.repo, reset)
    } else leaveRepo(result.reason)
  } catch (error) {
    if (mine !== startGen) return
    choices = []
    leaveRepo(errorMessage(error))
  } finally {
    if (mine === startGen && taking && takingReveal === taking) takingReveal = null
  }
}

/** Shows `reason` instead of a repository: what the one before left (rows, a log page still loading, branches) goes. */
function leaveRepo(reason: string): void {
  ++revealGen
  leaveOperation()
  setModeLayout(false)
  reviewBranch = undefined
  snapshot = null
  repo = null
  pendingView = null
  rows = []
  refs = null
  // An answer for the repository before must not draw its commits under the reason.
  ++loadToken
  loading = false
  loadError = reason
  selected.clear()
  recompute()
  renderTree()
  renderRows()
  updateFiles()
  updateDetails()
  void changes.load()
}

// ---------- Filters ----------

/** The reload the latest filter change started; a jump waits for it so it lands on the new rows. */
let filterReload: Promise<void> = Promise.resolve()

function applyFilter(change: Partial<LogFilter>, keepPending = false): void {
  if (!keepPending) pendingView = null
  filter = { ...filter, ...change }
  for (const key of Object.keys(filter) as (keyof LogFilter)[]) {
    const value = filter[key]
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) delete filter[key]
  }
  rememberView()
  filterBar.update()
  renderTree()
  filterReload = reloadLog()
}

function bindSearch(input: HTMLInputElement, apply: (text: string) => void, focusList: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => clearTimeout(timer)
  const submit = () => {
    cancel()
    apply(input.value.trim())
  }
  input.addEventListener('input', () => {
    cancel()
    timer = setTimeout(submit, 300)
  })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submit()
    else if (event.key === 'Escape' && input.value) {
      // Esc in an empty field is handled by the panel and takes focus back to the list.
      event.preventDefault()
      input.value = ''
      submit()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusList()
    }
  })
  return cancel
}

const cancelCommitSearch = bindSearch(searchInput, (text) => applyFilter({ text }), () => {
  viewport.focus()
  if (!selected.size && rows.length) selectOnly(0)
})
const toggleOption = (button: HTMLButtonElement, key: 'regex' | 'matchCase') => {
  const enabled = !filter[key]
  if (!reviewing) {
    prefs[key] = enabled
    savePrefs()
  }
  setSearchToggle(button, enabled)
  applyFilter({ [key]: enabled || undefined })
}
regexToggle.addEventListener('click', () => toggleOption(regexToggle, 'regex'))
caseToggle.addEventListener('click', () => toggleOption(caseToggle, 'matchCase'))
if (prefs.regex) filter.regex = true
if (prefs.matchCase) filter.matchCase = true

// ---------- Branches tree ----------

/** The ref "Show Backup" highlighted in the tree. */
let revealed: string | null = null

/** Left of Refresh: the current branch (or the detached commit), how far it is from its upstream, and an operation left in progress. */
function renderHead(): void {
  reviewButton.disabled = !repo || modeBusy
  const head = repo && !loadError ? repo.head : null
  if (!repo || !head?.hash) {
    headState.replaceChildren()
    headState.removeAttribute('title')
    return
  }
  const local = head.branch ? refs?.locals.find((ref) => ref.name === head.branch) : undefined
  // As WebStorm's branch widget: incoming then outgoing, each in its color, a count over 99 shown as 99+.
  const count = (n: number) => (n > 99 ? '99+' : String(n))
  const sync: Node[] = []
  if (local?.behind) sync.push(h('span', { class: 'in' }, icon('incoming'), count(local.behind)))
  if (local?.ahead) sync.push(h('span', { class: 'out' }, icon('outgoing'), count(local.ahead)))
  const counts = t('aheadBehindTip', { ahead: local?.ahead ?? 0, behind: local?.behind ?? 0 })
  headState.title = [repo.root, local?.upstream ? t('trackingTip', { upstream: local.upstream }) : '', sync.length ? counts : ''].filter(Boolean).join('\n')
  headState.replaceChildren()
  append(headState, [
    icon(head.branch ? 'branch' : 'commit'),
    h('span', { class: 'name' }, head.branch ?? shortHash(head.hash)),
    sync.length ? h('span', { class: 'sync', 'aria-label': counts }, ...sync) : null,
    repo.operation ? h('span', { class: 'op' }, repo.operation) : null
  ])
}

function renderTree(): void {
  renderHead()
  renderBranches(
    tree,
    {
      refs,
      filtered: filter.branches ?? [],
      collapsed,
      onCollapse: () => {
        prefs.collapsed = [...collapsed]
        savePrefs()
        renderTree()
      },
      select: (hash) => void jumpTo(hash),
      revealed,
      filterTo: (full, add) => !reviewing && applyFilter({ branches: branchFilter(filter.branches ?? [], full, add === true) }),
      menu: (event, ref) => branchMenu(event, ref)
    },
    treeSearch.value
  )
}
treeSearch.addEventListener('input', renderTree)
treeSearch.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !treeSearch.value) return
  event.preventDefault()
  treeSearch.value = ''
  renderTree()
})
// Any click in the tree ends the "Show Backup" highlight.
tree.addEventListener('mousedown', () => (revealed = null))

/** Opens the branches section and the folders down to `full`, highlights it and scrolls to it. */
function reveal(full: string): void {
  // The header's own click handler opens the section and saves the layout.
  if (activeSections().collapsed.branches) column.section('branches').header.click()
  const parts = full.split('/').slice(2, -1)
  const ids = full.startsWith('refs/tags/') ? ['tags'] : ['local', ...parts.map((_, i) => `local:${parts.slice(0, i + 1).join('/')}`)]
  for (const id of ids) collapsed.delete(id)
  prefs.collapsed = [...collapsed]
  savePrefs()
  treeSearch.value = ''
  revealed = full
  renderTree()
  tree.querySelector('.node-row.active')?.scrollIntoView({ block: 'nearest' })
}

type MenuRef = BranchRef & { kind: 'local' | 'remote' | 'tag' | 'head' }

function branchMenu(event: MouseEvent, ref: MenuRef): void {
  const entries = branchEntries(ref)
  if (entries) showMenu(event.clientX, event.clientY, entries)
}

/** The branch menu's items, for a right-click and for the branch letters. */
function branchEntries(ref: MenuRef): MenuEntry[] | null {
  if (!repo || reviewing) return null
  const scope = scopeOf(repo)
  const current = ref.kind === 'local' && ref.name === repo.head.branch
  const localName = ref.kind === 'remote' ? ref.name.slice(ref.name.indexOf('/') + 1) : ref.name
  // While an operation is stopped the worker refuses everything that moves HEAD.
  const operation = repo.operation
  const hintBusy = operation ? t('hintOperation', { operation }) : undefined
  const entries: MenuEntry[] = [
    ref.kind === 'local'
      ? { label: t('checkout'), key: 'branchCheckout', icon: 'checkout', disabled: current || Boolean(operation), hint: hintBusy ?? t('checkoutAlready'), run: () => void moveHead(scope, { kind: 'checkout', target: ref.name }, t('checkingOut', { name: ref.name })) }
      : ref.kind === 'remote'
        ? {
            label: t('checkoutAs', { name: localName }),
            key: 'branchCheckout',
            icon: 'checkout',
            disabled: Boolean(operation) || Boolean(refs?.locals.some((l) => l.name === localName)),
            hint: hintBusy ?? t('localBranchExists', { name: localName }),
            run: () => void moveHead(scope, { kind: 'checkout', target: localName, track: ref.full }, t('checkingOut', { name: localName }))
          }
        : { label: t('checkoutRevision'), key: 'branchCheckout', icon: 'checkout', disabled: ref.kind === 'head' || Boolean(operation), hint: hintBusy, run: () => void moveHead(scope, { kind: 'checkout', target: ref.hash, detach: true }, t('checkingOutBare')) },
    { label: t('newBranchFrom', { name: ref.name }), key: 'branchNew', icon: 'branch', run: () => void newBranch(scope, ref.hash) },
    'separator',
    { icon: 'search', key: 'branchShowOnly', label: filter.branches?.includes(ref.full) ? t('showAllBranches') : t('showOnly', { name: ref.name }), run: () => applyFilter({ branches: filter.branches?.includes(ref.full) ? [] : [ref.full] }) },
    { label: t('copyName'), key: 'branchCopy', icon: 'copy', run: () => copyText(ref.name) }
  ]
  const backup = (ref.kind === 'local' || ref.kind === 'tag') && ref.name.startsWith('backup/')
  const deleteBackupEntry: MenuEntry = { label: t('backupDelete'), key: 'branchDelete', icon: 'drop', run: () => void removeBackup(scope, ref) }
  if (backup) {
    entries.unshift(
      {
        label: t('backupRestore', { name: repo.head.branch ?? 'HEAD' }),
        key: 'branchRestore',
        icon: 'reset',
        disabled: current || Boolean(operation),
        hint: hintBusy ?? t('checkoutAlready'),
        run: () => void restoreBackup(scope, ref)
      },
      'separator'
    )
    if (ref.kind === 'tag') entries.push('separator', deleteBackupEntry)
  }
  if (ref.kind === 'local' || ref.kind === 'remote') {
    entries.push('separator')
    if (ref.kind === 'local') {
      entries.push({ label: t('branchRename'), key: 'branchRename', icon: 'edit', run: () => void renameBranch(scope, ref.name) })
      if (!current) entries.push(backup ? deleteBackupEntry : { label: t('branchDelete'), key: 'branchDelete', icon: 'drop', run: () => void deleteBranch(scope, ref.name, ref.hash) })
    }
    if (!current) {
      entries.push(
        // The worker takes the full ref: a short name can mean another ref (heads/x, tags/x, a tag named like the branch).
        { label: t('branchMerge'), key: 'branchMerge', icon: 'branch', disabled: Boolean(operation), hint: hintBusy, run: () => void merge(scope, ref) },
        { label: t('branchRebase'), key: 'branchRebase', icon: 'rebase', disabled: Boolean(operation), hint: hintBusy, run: () => void rebaseOnto(scope, ref) }
      )
    }
  }
  return entries
}

// ---------- Selection ----------

function selectedHashes(): string[] {
  return [...selected].sort((a, b) => (indexByHash.get(a) ?? 0) - (indexByHash.get(b) ?? 0))
}

function alignRow(index: number, reveal: boolean): void {
  const top = rowTop(index)
  const bottom = rowTop(index + 1)
  if (reveal) viewport.scrollTop = Math.max(0, top - viewport.clientHeight / 3)
  else if (top < viewport.scrollTop) viewport.scrollTop = top
  else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight
}

function ensureVisible(index: number, reveal = false): void {
  sizeLog()
  alignRow(index, reveal)
  const commit = rows[index]
  pendingScroll = narrow && !narrowHeights.has(commit) ? { index, commit, reveal } : null
}

function selectionChanged(): void {
  pendingView = null
  renderRows()
  updateFiles()
  rememberView()
  updateDetails()
}

function selectOnly(index: number): void {
  if (index < 0 || index >= rows.length) return
  selected.clear()
  selected.add(rows[index].hash)
  anchor = cursor = index
  ensureVisible(index)
  selectionChanged()
}

function selectRange(to: number, additive: boolean): void {
  if (to < 0 || to >= rows.length) return
  if (anchor < 0) anchor = to
  if (!additive) selected.clear()
  for (let i = Math.min(anchor, to); i <= Math.max(anchor, to); i++) selected.add(rows[i].hash)
  cursor = to
  ensureVisible(to)
  selectionChanged()
}

/** Counts revealCommit calls: one that waited for pages while a newer one came stops, as the newer is the user's last choice. */
let revealGen = 0

/**
 * Selects a commit asked for from outside: on HEAD's history first, else among every branch. `focus: false`
 * leaves the keyboard where it is; `file` becomes the current file once the selection's files load, if it is among them.
 * It stops after any wait in which a newer reveal came or the panel switched to another repository.
 */
async function revealCommit(hash: string, { focus = true, file }: { focus?: boolean; file?: string } = {}): Promise<void> {
  const mine = ++revealGen
  const root = repo?.root
  const current = () => mine === revealGen && repo?.root === root
  await loadUntil(() => indexByHash.has(hash))
  if (!current()) return
  if (!indexByHash.has(hash) && filter.branches?.length) applyFilter({ branches: [] })
  await jumpTo(hash, focus, current)
  if (!current() || !file || !selected.has(hash)) return
  const token = filesToken
  await filesLoad
  if (token === filesToken) markCurrentFile(file)
}

/** Selects `hash` once the pages that hold it are loaded; nothing when `current` says the wait was overtaken. */
async function jumpTo(hash: string, focus = true, current = () => true): Promise<void> {
  await loadUntil(() => indexByHash.has(hash))
  if (!current()) return
  const index = indexByHash.get(hash)
  if (index === undefined) {
    showBanner(isFiltered() || filter.branches?.length ? t('commitHidden') : t('commitNotInLog'), 'info')
    return
  }
  selectOnly(index)
  ensureVisible(index, true)
  if (focus) viewport.focus({ preventScroll: true })
}

viewport.addEventListener('mousedown', (event) => {
  const row = (event.target as HTMLElement).closest<HTMLElement>('.row')
  if (!row) return
  const index = Number(row.dataset.index)
  const hash = rows[index]?.hash
  if (!hash) return
  viewport.focus({ preventScroll: true })
  if (event.button === 2) {
    if (!selected.has(hash)) selectOnly(index)
    return
  }
  if (event.button !== 0) return
  if (reviewing) {
    // A view is of branch commits in a row: Ctrl picks none apart, and a commit below the branch only shows its details.
    if (event.shiftKey && reviewHashes.has(hash)) selectRange(index, false)
    else selectOnly(index)
    return pickView()
  }
  if (event.shiftKey) selectRange(index, event.ctrlKey || event.metaKey)
  else if (event.ctrlKey || event.metaKey) {
    if (selected.has(hash)) selected.delete(hash)
    else selected.add(hash)
    anchor = cursor = index
    selectionChanged()
  } else selectOnly(index)
})

viewport.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  if ((event.target as HTMLElement).closest('.row') && selected.size) commitMenu(event.clientX, event.clientY)
})

viewport.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey
  const pageTarget = (direction: -1 | 1) => {
    const height = viewport.clientHeight
    if (!narrow) return cursor + direction * Math.max(1, Math.floor(height / ROW_HEIGHT) - 1)
    const target = rowAt(rowTop(Math.max(0, cursor)) + direction * height) - direction
    return direction > 0 ? Math.max(cursor + 1, target) : Math.min(cursor - 1, target)
  }
  const move = (to: number) => {
    to = clamp(to, 0, rows.length - 1)
    if (event.shiftKey) selectRange(to, mod && !reviewing)
    else selectOnly(to)
    // A held key moves the selection only: the view of the commit it stops on loads when it comes up (settleView).
    if (reviewing) {
      if (event.repeat) viewBehind = true
      else pickView()
    }
  }
  switch (event.key) {
    case 'ArrowDown':
      move(cursor + 1)
      break
    case 'ArrowUp':
      move(cursor < 0 ? 0 : cursor - 1)
      break
    case 'PageDown':
      move(pageTarget(1))
      break
    case 'PageUp':
      move(pageTarget(-1))
      break
    case 'Home':
      move(0)
      break
    case 'End':
      move(rows.length - 1)
      break
    case 'a':
    case 'A':
      if (!mod) return
      if (reviewing) break
      rows.forEach((r) => selected.add(r.hash))
      anchor = 0
      cursor = rows.length - 1
      selectionChanged()
      break
    case 'c':
    case 'C':
      if (!mod || !(reviewing ? reviewHashes.size : selected.size)) return
      copyHashes()
      break
    case 'Escape': {
      // In review it also goes back to the whole branch.
      const view = reviewing && reviewView
      if (!selected.size && !view) return
      selected.clear()
      selectionChanged()
      if (view) setReviewView(null)
      break
    }
    default:
      return
  }
  event.preventDefault()
})

/** Arrows held over commits in review moved past them without loading their views. */
let viewBehind = false
const settleView = () => {
  if (!viewBehind) return
  viewBehind = false
  if (reviewing) pickView()
}
viewport.addEventListener('keyup', settleView)
viewport.addEventListener('blur', settleView)

/** The view of the selected branch commits: from the first parent of the oldest to the newest. None for a row without parents. */
function pickView(): void {
  const hashes = selectedHashes().filter((hash) => reviewHashes.has(hash))
  const from = rows[indexByHash.get(hashes[hashes.length - 1] ?? '') ?? -1]?.parents[0]
  if (from) setReviewView({ from, to: hashes[0] })
}

/** Shows `view` (null: the whole branch) in Files and the Diff tab; the branch as it is now is what later commits are new to. */
function setReviewView(view: ReviewView | null): void {
  if (!repo || !reviewing) return
  // The view already shown (a click on its commit, an arrow at the top) keeps the commits that are new to it.
  if (!sameView(view ?? undefined, reviewView ?? undefined)) {
    viewBase = snapshot && view ? { head: snapshot.head, hashes: new Set(snapshot.hashes) } : null
    tabBehind = true
  }
  reviewView = view
  rememberView()
  renderViewBar()
  void loadReviewFiles()
}

const sameView = (a?: ReviewView, b?: ReviewView) => a?.from === b?.from && a?.to === b?.to
/** The `{from, to}` a snapshot's files are of, for the worker; undefined for the whole branch. */
const viewOf = (review: HeadReview | null): ReviewView | undefined => review?.view && { from: review.view.from, to: review.view.to }

/** Whole branch while a view is open, and the banner offering the commits the branch got since the view was picked. */
function renderViewBar(): void {
  wholeButton.hidden = !reviewing || !reviewView
  const base = reviewing && reviewView ? viewBase : null
  const head = snapshot?.head
  // Only a HEAD the branch did not have is new: a base moved back adds old commits below it, not new ones.
  const fresh = base && head && !base.hashes.has(head) && snapshot ? snapshot.hashes.filter((hash) => !base.hashes.has(hash)) : []
  newCommits.classList.toggle('show', fresh.length > 0)
  if (!base || !head || !fresh.length) return
  const subject = rows[indexByHash.get(fresh[0]) ?? -1]?.subject
  // Down the first parents of HEAD to the first commit the branch had when the view was picked: an amend or rebase leaves
  // the old HEAD outside the branch, and a merged side branch brings commits rev-list may date below it. The worker's chain
  // holds when a log filter hides the agent's commits; the log rows stand in for a chain cut short.
  const chain = snapshot?.chain
  let from: string | undefined = chain?.find((hash) => base.hashes.has(hash))
  if (!from && chain && chain.length < REVIEW_CHAIN) from = snapshot!.from
  if (!from) {
    const isFresh = new Set(fresh)
    from = head
    while (from && isFresh.has(from)) from = rows[indexByHash.get(from) ?? -1]?.parents[0]
  }
  from ??= base.head
  newCommits.replaceChildren(
    h('div', { class: 'text' }, fresh.length === 1 && subject ? t('reviewNewCommit', { hash: shortHash(fresh[0]), subject }) : t('reviewNewCommits', { count: fresh.length })),
    h('button', { class: 'link', onclick: () => setReviewView({ from: from!, to: head }) }, t('reviewShowNew'))
  )
}

function copyHashes(): void {
  const hashes = reviewing ? [...reviewHashes] : selectedHashes()
  if (copyText(hashes.join(' '))) showBanner(hashes.length === 1 ? t('copiedHash', { hash: shortHash(hashes[0]) }) : t('copiedHashes', { count: hashes.length }), 'success')
}

// ---------- Files ----------

/** The files changed by the whole selection, in drawn order; the diff shows one of them. */
let selectionFiles: SelectionFile[] = []
/** The selection `selectionFiles` lists: the worker lists the same files again to open the Diff tab. */
let filesHashes: string[] = []
let fileTree: FileNode[] = []
let fileQuery: FileSearch = {}
let fileSearchResults: { tree: FileNode[]; expanded: Set<string> } | undefined
let filesScrollBeforeSearch = 0
let currentFile: string | null = null
let filesToken = 0
/** The selection's files as they load: 0 waits for them. */
let filesLoad: Promise<unknown> = Promise.resolve()
const openFolders = new Set<string>()
syncFolderButtons()
// The log can save its selection before the files or review discussions finish restoring.
let filesRestore: PanelView | undefined

const cancelFileSearch = bindSearch(filesSearch.input, applyFileSearch, () => (treeStop(filesPane) ?? filesSection.body).focus())
for (const key of ['regex', 'matchCase'] as const) {
  const button = filesSearch[key]
  button.addEventListener('click', () => {
    fileQuery[key] = !fileQuery[key]
    setSearchToggle(button, fileQuery[key])
    cancelFileSearch()
    applyFileSearch(filesSearch.input.value.trim())
  })
}

function applyFileSearch(text: string): void {
  const wasSearching = Boolean(fileQuery.text)
  if (!wasSearching && text) filesScrollBeforeSearch = filesPane.querySelector('.ft')?.scrollTop ?? 0
  fileQuery.text = text
  fileSearchResults = undefined
  filesSearch.input.removeAttribute('aria-invalid')
  if (fileTree.length) {
    drawFiles()
    if (text || wasSearching) filesPane.firstElementChild?.scrollTo(0, text ? 0 : filesScrollBeforeSearch)
  }
  rememberView()
}

function restoreFileScroll(scroll = 0): void {
  filesScrollBeforeSearch = scroll
  if (!fileQuery.text) filesPane.firstElementChild?.scrollTo(0, scroll)
}

/** Whether every folder shown in Files is open: the button then folds them, else it opens them all. */
function foldersOpen(): boolean {
  const folders = fileSearchResults?.expanded ?? openFolders
  return dirPaths(fileSearchResults?.tree ?? fileTree).every((path) => folders.has(path))
}

function syncFolderButtons(): void {
  const { files } = prefs.folders
  const fold = foldersOpen() ? 'collapseAll' : 'expandAll'
  foldButton.hidden = !files
  setAction(foldButton, fold, t(fold), withKey(t(fold), 'folders'))
  setAction(foldersButton, files ? 'list' : 'folders', t(files ? 'foldersHide' : 'foldersShow'))
}

function renderFilesNote(text: string): void {
  filesPane.replaceChildren(h('div', { class: 'sec-note' }, text))
}

function drawFiles(): void {
  const { text, regex, matchCase } = fileQuery
  if (text && !fileSearchResults) {
    let pattern: RegExp | undefined
    try {
      if (regex) pattern = new RegExp(text, matchCase ? '' : 'i')
    } catch {
      filesSearch.input.setAttribute('aria-invalid', 'true')
      return renderFilesNote(t('fileSearchInvalid'))
    }
    const query = matchCase ? text : text.toLowerCase()
    const matches = (path: string) => pattern ? pattern.test(path) : (matchCase ? path : path.toLowerCase()).includes(query)
    const tree = buildFileTree(selectionFiles.filter(({ path, oldPath }) => matches(path) || (oldPath && matches(oldPath))))
    fileSearchResults = { tree, expanded: new Set(dirPaths(tree)) }
  }
  const tree = fileSearchResults?.tree ?? fileTree
  if (text && !tree.length) return renderFilesNote(t('fileSearchEmpty'))
  syncFolderButtons()
  renderFileTree(filesPane, tree, {
    flat: !prefs.folders.files,
    expanded: fileSearchResults?.expanded ?? openFolders,
    current: currentFile,
    review: reviewing,
    open: (file) => openFile(selectionFiles.indexOf(file)),
    onToggle: () => { drawFiles(); rememberView() },
    drafts: (file) => reviewDrafts.has(file.path),
    // A view places an outdated note on the version it was written on; the whole branch places none.
    notes: (file) => reviewing ? repoNotes.filter((n) => n.reviewPath === file.path) : [],
    openNote: (file, note) => openFile(selectionFiles.indexOf(file), note.id)
  })
}

let repoNotes: ReviewNote[] = []
let notesToken = 0

async function loadReviewNotes(root: string, range: HeadReview): Promise<void> {
  const token = ++notesToken
  try {
    const [answer, drafts] = await Promise.all([api.reviewNotes(root, range.branch, range.head, viewOf(range)), api.draftPaths(root, range.branch)])
    if (token !== notesToken || snapshot !== range) return
    repoNotes = answer.notes
    reviewDrafts = new Set(drafts)
    if (answer.warning) showBanner(answer.warning, 'info')
  } catch (error) {
    if (token !== notesToken || snapshot !== range) return
    if (errorMessage(error) === t('reviewRangeChanged')) scheduleRefresh(50)
    else showBanner(t('notesLoadFailed', { error: errorMessage(error) }), 'error')
  }
  // Restore against the complete tree: an intermediate tree without discussion rows would clamp the scrollbar.
  const restore = filesRestore
  filesRestore = undefined
  if (fileTree.length) {
    drawFiles()
    if (restore) {
      restoreFileScroll(restore.scroll)
      if (currentFile) markCurrentFile(currentFile)
    }
  }
}

const notesChanged = ({ root }: { root: string }) => {
  if (root === repo?.root && reviewing && snapshot) void loadReviewNotes(root, snapshot)
}
orca.plugin.on('notes.changed', notesChanged)
orca.plugin.on('drafts.changed', notesChanged)

function setModeLayout(active: boolean): void {
  if (active !== reviewing) {
    reviewing = active
    reviewSections = normalizeSections({ collapsed: { branches: true, changes: true, commits: true, details: true } })
    column.setPrefs(activeSections())
  }
  reviewButton.setAttribute('aria-pressed', String(active))
  reviewButton.title = t('reviewModeButton')
  // The review's commits carry a mark in a column of its own before the graph.
  viewport.classList.toggle('reviewing', active)
  discussionsButton.hidden = !active
  renderViewBar()
}

async function toggleReview(): Promise<void> {
  if (!repo || modeBusy) return
  const root = repo.root
  rememberView()
  modeBusy = true
  reviewButton.disabled = true
  try {
    const mode = await api.reviewMode(root, !reviewing)
    if (repo?.root !== root) return
    setModeLayout(mode.active)
    setRepo(repo, true)
  } catch (error) {
    if (repo?.root === root) showBanner(errorMessage(error), 'error')
  } finally {
    modeBusy = false
    reviewButton.disabled = !repo
  }
}

reviewButton.addEventListener('click', () => void toggleReview())
filesPane.addEventListener('scroll', (event) => {
  if (event.target === filesPane.firstElementChild && !pendingView) rememberView()
}, true)

/** Shows `next` in the Diff tab: its view, or the whole branch. A view the tab refused goes again with the next HEAD. */
function sendTab(root: string, next: HeadReview, token: number): void {
  const shown = viewOf(next)
  tabView = undefined
  tabBehind = false
  void api.refreshReviewDiff(root, next, shown ?? null).then((result) => {
    if (result.ok) tabView = shown
  }, (error) => {
    if (token === filesToken) showBanner(errorMessage(error), 'error')
  })
}

/** `refreshTab`: false when the Diff tab already shows what the panel is about to (the worker opened it). */
async function loadReviewFiles(refreshTab = true): Promise<void> {
  if (!repo || !reviewing) return
  const root = repo.root
  const token = ++filesToken
  const view = reviewView
  try {
    const next = await api.reviewSnapshot(root, view ?? undefined)
    if (token !== filesToken || !reviewing) return
    if (next.gone && view) {
      reviewView = null
      viewBase = null
      showBanner(t('reviewViewGone', { hash: shortHash(view.to) }), 'info')
      rememberView()
    }
    // A view restored or revealed before any snapshot: new commits are new to the branch it first loads on.
    if (reviewView && !viewBase) viewBase = { head: next.head, hashes: new Set(next.hashes) }
    if (snapshot?.head === next.head && snapshot.from === next.from && snapshot.branch === next.branch && snapshot.base === next.base &&
        snapshot.hashes.length === next.hashes.length && next.hashes.every((hash) => reviewHashes.has(hash)) && sameView(snapshot.view, next.view)) {
      // The same snapshot, but a pick back to it (B, then A before B came) still owes the tab its view.
      if (tabBehind && refreshTab) sendTab(root, snapshot, token)
      return renderViewBar()
    }
    const previous = snapshot
    const closed = filesRestore?.closedFolders ?? dirPaths(fileTree).filter((path) => !openFolders.has(path))
    const oldPath = currentFile
    snapshot = next
    reviewHashes = new Set(next.hashes)
    viewHashes = new Set(next.view?.hashes)
    reviewButton.title = t('reviewModeButton') + ' · ' + next.branch + ' → ' + next.base
    fileTree = buildFileTree(next.files)
    selectionFiles = orderedFiles(fileTree)
    fileSearchResults = undefined
    openFolders.clear()
    for (const path of dirPaths(fileTree)) if (!closed.includes(path)) openFolders.add(path)
    currentFile = oldPath ? selectionFiles.find((f) => f.path === oldPath || f.oldPath === oldPath)?.path ?? null : null
    filesSection.setSummary(t('filesCount', { count: next.files.length }))
    repoNotes = []
    reviewDrafts.clear()
    if (!selectionFiles.length) renderFilesNote(t('reviewNoChanges'))
    else if (!previous && !filesRestore) drawFiles()
    renderRows()
    renderViewBar()
    updateDetails()
    void loadReviewNotes(root, next)
    // A view has the same files at any HEAD: a new commit leaves it, and its tab, as they are.
    const pinned = next.view && sameView(previous?.view, next.view) && sameView(tabView, next.view)
    if (((previous && !pinned) || tabBehind) && refreshTab) sendTab(root, next, token)
  } catch (error) {
    if (token !== filesToken) return
    snapshot = null
    ++notesToken
    reviewHashes.clear()
    viewHashes.clear()
    fileTree = []
    selectionFiles = []
    fileSearchResults = undefined
    repoNotes = []
    reviewDrafts.clear()
    filesSection.setSummary('')
    renderFilesNote(errorMessage(error))
    renderRows()
    updateDetails()
    tabView = undefined
    // The tab keeps the view the panel keeps, and gets the files with the next snapshot.
    tabBehind = true
    void api.refreshReviewDiff(root, undefined, reviewView).catch(() => undefined)
  }
}

/** Opens all folders of Files, or folds them when all are open. */
function setAllFolders(): void {
  if (!fileTree.length || (fileQuery.text && !fileSearchResults)) return
  if (!prefs.folders.files) return showNotice(t('foldersNone'))
  const paths = dirPaths(fileSearchResults?.tree ?? fileTree)
  const folders = fileSearchResults?.expanded ?? openFolders
  const open = !foldersOpen()
  folders.clear()
  if (open) for (const path of paths) folders.add(path)
  drawFiles()
  rememberView()
}

/** Makes `selectionFiles[index]` the current file and shows its diff in the Diff tab, scrolled to the card of `note` when given. */
function openFile(index: number, note?: string): void {
  if (!repo || index < 0 || index >= selectionFiles.length) return
  currentFile = selectionFiles[index].path
  rememberView()
  drawFiles()
  changes.current(null)
  const root = repo.root
  const file = selectionFiles[index]
  void openTab(() => reviewing ? api.openReviewDiff(root, file, note, snapshot?.branch, viewOf(snapshot)) : api.openDiff(root, filesHashes, file, note))
}

function updateFiles(revealCurrent = false, restore?: PanelView): void {
  if (reviewing) return
  const token = ++filesToken
  const hashes = selectedHashes()
  filesRestore = hashes.length ? restore : undefined
  selectionFiles = []
  fileTree = []
  fileSearchResults = undefined
  if (!repo || !hashes.length) {
    currentFile = null
    filesSection.setSummary('')
    renderFilesNote(t('filesPlaceholder'))
    return
  }
  filesSection.setSummary('…')
  filesLoad = api
    .selectionFiles(repo.root, hashes)
    .then((files) => {
      if (token !== filesToken) return
      filesRestore = undefined
      filesHashes = hashes
      fileTree = buildFileTree(files)
      selectionFiles = orderedFiles(fileTree)
      openFolders.clear()
      for (const path of dirPaths(fileTree)) if (!restore?.closedFolders?.includes(path)) openFolders.add(path)
      // The open file stays open when the new selection still changes it.
      if (currentFile && !selectionFiles.some((file) => file.path === currentFile)) {
        currentFile = null
        rememberView()
      }
      filesSection.setSummary(t('filesCount', { count: files.length }))
      // A new selection's files start at the top: the redraw keeps the place the old tree was scrolled to.
      if (files.length) {
        drawFiles()
        restoreFileScroll(restore?.scroll)
        if (revealCurrent && currentFile) markCurrentFile(currentFile)
      } else renderFilesNote('')
    })
    .catch((error) => {
      if (token !== filesToken) return
      currentFile = null
      filesSection.setSummary('')
      renderFilesNote(errorMessage(error))
    })
}

// ---------- Details ----------

/** Open rows of the details list; reset when the selection changes: one commit opens, several stay closed. */
const expanded = new Set<string>()
let detailsKey = ''
/** Details by hash, until the repository changes. */
const detailsCache = new Map<string, Promise<CommitDetails>>()
/** The selection changed while the details section was collapsed: render it when it opens. */
let detailsStale = false
/** Reloads the drawn list in place: for a refresh that leaves the selection as it was. */
let reloadDetails = () => {}
function updateDetails(): void {
  const hashes = selectedHashes()
  const count = reviewing ? reviewHashes.size : selected.size
  column.section('commits').setSummary(count ? t(reviewing ? 'reviewCommitsCount' : 'selectedCount', { count }) : '')
  column.section('details').setSummary(hashes.length ? t('commitsCount', { count: hashes.length }) : '')
  detailsStale = activeSections().collapsed.details
  if (detailsStale) return
  if (!repo || !hashes.length) {
    detailsKey = ''
    renderPlaceholder(detailsPane, repo ? t('detailsPlaceholder') : '')
    return
  }
  if (hashes.join() === detailsKey) return reloadDetails()
  const shown = hashes.map((hash) => rows[indexByHash.get(hash)!]).filter(Boolean)
  // Rows a reload has not brought back yet: the next call draws the list again instead of keeping a short one.
  detailsKey = shown.length === hashes.length ? hashes.join() : ''
  expanded.clear()
  if (hashes.length === 1) expanded.add(hashes[0])
  const root = repo.root
  reloadDetails = renderCommitList(
    detailsPane,
    shown,
    {
      expanded,
      load: (hash) => {
        const key = `${root}\0${hash}`
        let details = detailsCache.get(key)
        if (!details) {
          details = api.details(root, hash)
          detailsCache.set(key, details)
          // A failed load must not stay cached.
          details.catch(() => detailsCache.delete(key))
        }
        return details
      },
      select: (hash) => void jumpTo(hash),
      onToggle: () => {}
    }
  )
}

// ---------- Actions ----------

const UNDOABLE = new Set<string>(['cherryPick', 'revert', 'reset', 'squash', 'fixup', 'drop', 'reword', 'rebase', 'merge', 'rebaseOnto'])
const BRANCH_KINDS = new Set<string>(['rename', 'delete', 'merge', 'rebaseOnto'])
/** Actions on the current branch, and checkouts: they run only on the HEAD the user saw when the flow started. */
const ON_HEAD = new Set<string>([...UNDOABLE, 'undo', 'checkout'])

/** The repository a flow acts on and the HEAD it saw, taken before the flow's first dialog. */
interface Scope {
  root: string
  /** Null: no commit yet. Undefined: no HEAD was seen, so an action on the current branch is refused. */
  head?: string | null
  /** `head` is the one the worker reported leaving: the shown HEAD can lag behind it until the refresh lands, so only the worker checks it. */
  reported?: boolean
}

const scopeOf = (info: RepoInfo): Scope => ({ root: info.root, head: info.head.hash })

/**
 * Whether the shown repository is still the one `scope` was taken on (and, with `onHead`, still at
 * its HEAD); a workspace switch swaps it while a dialog is open. When not, a banner says nothing ran.
 */
function unchanged(scope: Scope, onHead = false): boolean {
  if (repo?.root === scope.root && (!onHead || (scope.head !== undefined && repo.head.hash === scope.head))) return true
  showBanner(t('repoChanged'), 'error')
  return false
}

/** This panel's changes, by the request id the worker echoes in `action.done`. */
const late = lateResults<BranchActionResult>()

/** After Orca stopped waiting for change `id` (it gives up after 120 s): `finish` shows its result once it comes. Whether it is still to come. */
function awaitLate(id: string, finish: (result: BranchActionResult) => void): boolean {
  const state = late.wait(id, finish)
  if (state === 'later') showBanner(t('stillRunning'), 'info', [], true)
  // The worker restarted while the request was in flight: the result is never posted.
  else if (state === 'lost') showBanner(t('workerRestarted'), 'error')
  return state === 'later'
}

/** `text`, naming the repository at `root` when it is not the one shown: a late result can come after a switch. */
function about(root: string, text: string): string {
  return root === repo?.root ? text : t('inRepository', { name: root.split(/[\\/]/).filter(Boolean).pop() ?? root, text })
}

/**
 * Runs `action` on the repository of `scope`. The worker refuses an action on the current branch when HEAD
 * is no longer the one `scope` saw, and makes `backup` before anything else.
 */
async function act(scope: Scope, action: ActionRequest | BranchAction | BackupDelete, progress: string, backup?: BackupRequest): Promise<BranchActionResult | null> {
  const onHead = ON_HEAD.has(action.kind) || (action.kind === 'branch' && action.checkout)
  if (!unchanged(scope, onHead && !scope.reported)) return null
  const root = scope.root
  // Always for an action on HEAD: the worker refuses one that comes without it.
  const guard = { ...(onHead ? { expectHead: scope.head } : {}), ...(backup ? { backup } : {}) }
  const done = busy(progress)
  const id = late.start()
  let result: BranchActionResult
  try {
    if (action.kind === 'deleteBackup') result = await api.deleteBackup(root, action, id)
    else result = BRANCH_KINDS.has(action.kind) ? await api.branch(root, action as BranchAction, guard, id) : await api.run(root, action as ActionRequest, guard, id)
  } catch (error) {
    // Orca stopped waiting, git did not: no failure to report. The worker's action.done brings the result.
    if (timedOut(error)) {
      awaitLate(id, (ended) => void report(root, action, ended, backup, true))
      return null
    }
    result = { ok: false, message: errorMessage(error) }
  } finally {
    done()
  }
  late.end(id)
  return report(root, action, result, backup)
}

/**
 * Shows how `action` on `root` ended, with Undo and the backup it made, and refreshes the panel. `afterTimeout`: the flow that
 * would ask to force a delete or to leave commits has ended, so such a refusal shows as a failure.
 */
async function report(root: string, action: ActionRequest | BranchAction | BackupDelete, result: BranchActionResult, backup?: BackupRequest, afterTimeout = false): Promise<BranchActionResult> {
  // A late result can come after a switch to another repository: then it is named, and this one's filter and buttons stay.
  const here = root === repo?.root
  // The worker reports a backup it made even when the action then failed.
  const made = here && backup && result.backup ? `refs/${backup.kind === 'tag' ? 'tags' : 'heads'}/${result.backup}` : null
  const show = made ? [{ label: t('showBackup'), run: () => reveal(made) }] : []
  // git's own warnings, one per line, after the message: they say what git left behind.
  const text = about(root, [[result.message, result.backup && t('backupMade', { name: result.backup }), result.backup && result.stash && t('backupStashed', { hash: shortHash(result.stash) })].filter(Boolean).join(' '), ...(result.gitWarnings ?? [])].join('\n'))
  if (result.ok) {
    if (here) {
      if (action.kind === 'rename') followBranch(action.name, action.newName)
      else if (action.kind === 'delete') followBranch(action.name)
      else if (action.kind === 'deleteBackup') dropFilter(`refs/${action.ref === 'tag' ? 'tags' : 'heads'}/${action.name}`)
    }
    const previous = result.previousHead
    // The Undo stays bound to this repository and, through the worker, to the HEAD this action left.
    const undo = here && previous && result.head && UNDOABLE.has(action.kind)
      ? [{ label: t('undo'), run: () => void act({ root, head: result.head, reported: true }, { kind: 'reset', hash: previous, mode: 'keep' }, t('progUndoing')).then((r) => r?.ok && showBanner(t('restoredHead', { hash: shortHash(previous) }), 'success')) }]
      : []
    showBanner(text, result.warning ? 'info' : 'success', [...undo, ...show], result.warning || Boolean(result.gitWarnings?.length) || Boolean(result.stash))
  } else if (afterTimeout || (!result.needsForce && !result.leaves && !result.atRisk)) showBanner(text, 'error', show)
  await refreshAll()
  return result
}

/** Moves the log's branch filter to a renamed branch, or drops a deleted one: git fails on a missing ref. */
function followBranch(name: string, newName?: string): void {
  const old = `refs/heads/${name}`
  if (!filter.branches?.includes(old)) return
  applyFilter({ branches: filter.branches.flatMap((ref) => (ref !== old ? [ref] : newName ? [`refs/heads/${newName}`] : [])) })
}

const dropFilter = (full: string) => filter.branches?.includes(full) && applyFilter({ branches: filter.branches.filter((ref) => ref !== full) })

/** The backup offer for a confirmation; none when the `offerBackup` setting is off or there is no commit to keep. */
async function offerBackup(root: string, branch: string | null, target: string | null | undefined): Promise<BackupBlock | undefined> {
  if (!target) return undefined
  const settings = await orca.settings.get().catch((): Record<string, unknown> => ({}))
  if (settings.offerBackup === false) return undefined
  const taken = new Set([...(refs?.locals ?? []), ...(refs?.tags ?? [])].map((ref) => ref.name))
  return backupBlock({
    label: branch ?? 'HEAD',
    name: suggestBackupName(branch, target, taken, new Date()),
    target,
    kind: settings.backupKind === 'tag' ? 'tag' : 'branch',
    taken,
    onKind: (kind) => void orca.settings.set('backupKind', kind).catch(() => undefined),
    check: (kind, name) =>
      api.backupCheck(root, kind, name).then(
        (result) => (result.ok ? null : result.reason),
        (error) => errorMessage(error)
      )
  })
}

/** A backup of the current branch at the HEAD `scope` saw. */
const offerHeadBackup = (scope: Scope) => offerBackup(scope.root, repo?.head.branch ?? null, scope.head)

/** Confirms a rewrite of the current branch, with the pushed warning and the backup offer when they apply. */
function confirmRewrite(title: string, pushed: string[], ok: string, backup?: BackupBlock): Promise<boolean> {
  return confirm(title, [t('rewriteConfirm', { name: repo?.head.branch ?? 'HEAD' }), pushed.length ? pushedWarning(pushed) : null], ok, pushed.length > 0, backup)
}

async function checked(scope: Scope, kind: RewriteKind, hashes: string[]) {
  const done = busy(t('checking'))
  try {
    const check = await api.check(scope.root, kind, hashes)
    if (!check.ok) {
      showBanner(check.reason, 'error')
      return null
    }
    return check
  } catch (error) {
    showBanner(errorMessage(error), 'error')
    return null
  } finally {
    done()
  }
}

async function squash(scope: Scope, hashes: string[]): Promise<void> {
  const check = await checked(scope, 'squash', hashes)
  if (!check) return
  const chosen = new Set(hashes)
  const combined = check.commits.filter((c) => chosen.has(c.hash)).map((c) => c.message).join('\n\n')
  const backup = await offerHeadBackup(scope)
  const message = await editMessage(t('squashTitle'), combined, t('btnSquash'), check.pushed.length ? pushedWarning(check.pushed) : null, backup)
  if (message) await act(scope, { kind: 'squash', hashes, message }, t('progSquashing', { count: hashes.length }), backup?.value())
}

async function fixup(scope: Scope, hashes: string[]): Promise<void> {
  const check = await checked(scope, 'fixup', hashes)
  if (!check) return
  const backup = await offerHeadBackup(scope)
  if (await confirmRewrite(hashes.length > 1 ? t('cmFixupMany') : t('cmFixupPrev'), check.pushed, t('btnFixup'), backup)) {
    await act(scope, { kind: 'fixup', hashes }, t('progFixingUp'), backup?.value())
  }
}

async function drop(scope: Scope, hashes: string[]): Promise<void> {
  const check = await checked(scope, 'drop', hashes)
  if (!check) return
  const backup = await offerHeadBackup(scope)
  if (await confirmRewrite(t('dropTitle', { count: hashes.length }), check.pushed, t('btnDrop'), backup)) {
    await act(scope, { kind: 'drop', hashes }, t('progDropping', { count: hashes.length }), backup?.value())
  }
}

async function reword(scope: Scope, hash: string): Promise<void> {
  const check = await checked(scope, 'reword', [hash])
  if (!check) return
  const current = check.commits.find((c) => c.hash === hash)?.message ?? ''
  const backup = await offerHeadBackup(scope)
  const message = await editMessage(t('rewordTitle'), current, t('ok'), check.pushed.length ? pushedWarning(check.pushed) : null, backup)
  if (message && message !== current) await act(scope, { kind: 'reword', hash, message }, t('progUpdatingMessage'), backup?.value())
}

async function rebaseFrom(scope: Scope, hash: string): Promise<void> {
  const check = await checked(scope, 'rebase', [hash])
  if (!check) return
  const backup = await offerHeadBackup(scope)
  const plan = await askRebasePlan(check.commits, check.pushed, backup)
  if (plan) await act(scope, { kind: 'rebase', plan }, t('progRebasing'), backup?.value())
}

async function undoCommit(scope: Scope, hash: string): Promise<void> {
  const check = await checked(scope, 'undo', [hash])
  if (!check) return
  const text = [t('undoCommitConfirm', { name: repo?.head.branch ?? 'HEAD' }), check.pushed.length ? pushedWarning(check.pushed) : null]
  if (await confirm(t('undoCommitTitle'), text, t('btnUndoCommit'), check.pushed.length > 0)) await act(scope, { kind: 'undo', hash }, t('progUndoingCommit'))
}

// Cherry-Pick, Revert and Merge add commits to the current branch, so a stray letter must not run them: they ask first.
async function cherryPick(scope: Scope, hashes: string[]): Promise<void> {
  const name = repo?.head.branch ?? 'HEAD'
  if (await confirm(t('cherryPickTitle', { count: hashes.length, name }), t('cherryPickConfirm', { name }), t('btnCherryPick'))) {
    await act(scope, { kind: 'cherryPick', hashes }, t('progCherryPick'))
  }
}

async function revert(scope: Scope, hashes: string[]): Promise<void> {
  const name = repo?.head.branch ?? 'HEAD'
  if (await confirm(t('revertTitle', { count: hashes.length, name }), t('revertConfirm', { name }), t('btnRevert'))) {
    await act(scope, { kind: 'revert', hashes }, t('progReverting'))
  }
}

async function merge(scope: Scope, ref: BranchRef): Promise<void> {
  const current = repo?.head.branch ?? 'HEAD'
  if (await confirm(t('mergeTitle', { name: ref.name, current }), t('mergeConfirm', { name: ref.name, current }), t('btnMerge'))) {
    await act(scope, { kind: 'merge', name: ref.full, tip: ref.hash }, t('branchMerging', { name: ref.name }))
  }
}

/**
 * Runs a checkout, or a new branch checked out. The worker refuses and says why until each question is answered:
 * when HEAD is detached on commits no branch holds, this confirms leaving them, with the backup offer Reset makes;
 * when the move would touch uncommitted changes, it asks to stash them or take them along. Then it runs it again.
 */
async function moveHead(scope: Scope, action: Extract<ActionRequest, { kind: 'checkout' | 'branch' }>, progress: string): Promise<void> {
  let request = action
  // Sent once: the worker makes the backup before it checks anything else.
  let backup: BackupRequest | undefined
  for (;;) {
    const result = await act(scope, request, progress, backup)
    backup = undefined
    if (result?.atRisk) {
      const from = repo?.head.branch ?? shortHash(repo?.head.hash ?? '')
      const to = request.kind === 'branch' ? request.name : request.detach ? shortHash(request.target) : request.target
      const choice = await askCheckout(result.atRisk, from, to)
      if (!choice) return
      request = { ...request, [choice]: true }
    } else if (result?.leaves) {
      const block = await offerHeadBackup(scope)
      const list = h('ul', { class: 'file-list mono' }, ...result.leaves.map((hash) => h('li', null, `${shortHash(hash)} ${rows[indexByHash.get(hash) ?? -1]?.subject ?? ''}`)))
      if (!(await confirm(t('leaveTitle'), [result.message, list], t('btnContinue'), true, block))) return
      request = { ...request, leave: true }
      backup = block?.value()
    } else return
  }
}

async function newBranch(scope: Scope, hash: string): Promise<void> {
  // While an operation is stopped only the branch itself can be made: no checkout to offer.
  const checkout = repo?.operation ? undefined : { label: t('checkoutBranchLabel'), checked: true }
  const answer = await askName(t('newBranchTitle'), t('branchNameLabel'), t('create'), checkout)
  if (answer) await moveHead(scope, { kind: 'branch', hash, name: answer.name, checkout: answer.checked }, t('progCreatingBranch'))
}

async function renameBranch(scope: Scope, name: string): Promise<void> {
  const answer = await askName(t('branchRenameTitle'), t('branchNewName'), t('branchRenameOk'), undefined, name)
  if (answer && answer.name !== name) await act(scope, { kind: 'rename', name, newName: answer.name }, t('branchRenaming', { name }))
}

/** `hash`: the branch tip the menu showed; the backup of an unmerged branch keeps it. */
async function deleteBranch(scope: Scope, name: string, hash: string): Promise<void> {
  if (!(await confirm(t('branchDeleteTitle'), t('branchDeleteConfirm', { name }), t('branchDelete'), true))) return
  const result = await act(scope, { kind: 'delete', name, force: false }, t('branchDeleting', { name }))
  if (!result?.needsForce) return
  const backup = await offerBackup(scope.root, name, hash)
  if (await confirm(t('branchDeleteTitle'), t('branchDeleteForce', { name }), t('branchDelete'), true, backup)) {
    await act(scope, { kind: 'delete', name, force: true, tip: hash }, t('branchDeleting', { name }), backup?.value())
  }
}

async function rebaseOnto(scope: Scope, ref: BranchRef): Promise<void> {
  const name = ref.name
  const done = busy(t('checking'))
  let pushed: string[]
  try {
    pushed = (await api.branchCheck(scope.root, ref.full)).pushed
  } catch (error) {
    showBanner(errorMessage(error), 'error')
    return
  } finally {
    done()
  }
  const backup = await offerHeadBackup(scope)
  if (await confirmRewrite(t('rebaseOntoTitle', { name: repo?.head.branch ?? 'HEAD', target: name }), pushed, t('btnRebase'), backup)) {
    await act(scope, { kind: 'rebaseOnto', name: ref.full, tip: ref.hash }, t('branchRebasing', { name }), backup?.value())
  }
}

async function newTag(scope: Scope, hash: string): Promise<void> {
  const answer = await askName(t('newTagTitle', { hash: shortHash(hash) }), t('tagNameLabel'), t('create'))
  if (answer) await act(scope, { kind: 'tag', hash, name: answer.name }, t('progCreatingTag'))
}

async function reset(scope: Scope, hash: string): Promise<void> {
  const done = busy(t('checking'))
  let state: ResetCheck
  try {
    state = await api.resetCheck(scope.root, hash)
  } catch (error) {
    showBanner(errorMessage(error), 'error')
    return
  } finally {
    done()
  }
  const backup = await offerHeadBackup(scope)
  const mode = await askReset(repo?.head.branch ?? null, hash, backup, state)
  if (!mode) return
  const request = backup?.value()
  if (mode === 'hard') {
    // Asked even with the stash: it keeps tracked changes only, not the listed untracked files or nested repositories.
    const nested = state.repositories.length || state.unchecked?.length || state.submodules?.length || state.assumeUnchanged?.length || state.indexUnchecked
    const text = t(!request?.stash ? 'hardResetConfirm' : nested ? 'hardResetStashConfirmNested' : 'hardResetStashConfirm')
    if (!(await confirm(t('hardResetTitle'), [text, overwrittenWarning(state, Boolean(request?.stash))], t('reset'), true))) return
  }
  await act(scope, { kind: 'reset', hash, mode }, t('progResetting'), request)
}

/** Resets the current branch to a backup with --keep: git refuses rather than overwrite local changes. */
async function restoreBackup(scope: Scope, ref: BranchRef): Promise<void> {
  const backup = await offerHeadBackup(scope)
  const text = t('backupRestoreConfirm', { name: repo?.head.branch ?? 'HEAD', backup: ref.name, hash: shortHash(ref.hash) })
  if (await confirm(t('backupRestoreTitle'), text, t('btnRestore'), false, backup)) {
    await act(scope, { kind: 'reset', hash: ref.hash, mode: 'keep' }, t('progResetting'), backup?.value())
  }
}

async function removeBackup(scope: Scope, ref: BranchRef & { kind: string }): Promise<void> {
  if (await confirm(t('backupDelete'), t('backupDeleteConfirm', { name: ref.name }), t('branchDelete'), true)) {
    await act(scope, { kind: 'deleteBackup', ref: ref.kind === 'tag' ? 'tag' : 'branch', name: ref.name, hash: ref.hash }, t('branchDeleting', { name: ref.name }))
  }
}

async function createPatch(scope: Scope, hashes: string[]): Promise<void> {
  const root = scope.root
  const done = busy(t('progCreatingPatch'))
  let preview
  try {
    preview = await api.patch(root, hashes)
  } catch (error) {
    preview = { ok: false as const, reason: errorMessage(error) }
  } finally {
    done()
  }
  if (!preview.ok) return showBanner(preview.reason, 'error')
  const choice = await askPatch(hashes.length, preview.size, preview.name, preview.text ? null : t(preview.notUtf8 ? 'patchNotUtf8' : 'patchTooLarge'))
  if (!choice || !unchanged(scope)) return
  if (choice.action === 'copy') {
    if (copyText(preview.text!)) showBanner(hashes.length === 1 ? t('patchCopiedOne', { hash: shortHash(hashes[0]) }) : t('patchCopiedMany', { count: hashes.length }), 'success')
    else showBanner(t('clipboardFailed'), 'error')
    return
  }
  try {
    let saved = await api.patch(root, hashes, choice.path)
    if (!saved.ok && saved.exists) {
      if (!(await confirm(t('fileExistsTitle'), t('overwriteQuestion', { reason: saved.reason }), t('overwrite'), true)) || !unchanged(scope)) return
      saved = await api.patch(root, hashes, choice.path, true)
    }
    if (!saved.ok) return showBanner(saved.reason, 'error')
    const path = saved.path!
    showBanner(t('patchSaved', { path }), 'success', [{ label: t('copyPath'), run: () => void copyText(path) }])
  } catch (error) {
    showBanner(errorMessage(error), 'error')
  }
}

function commitMenu(x: number, y: number): void {
  const entries = commitEntries()
  if (entries) showMenu(x, y, entries, viewport)
}

/** The commit menu's items for the selection, for a right-click and for the commit letters; null with none selected. */
function commitEntries(): MenuEntry[] | null {
  if (reviewing || !repo || !selected.size) return null
  const scope = scopeOf(repo)
  const hashes = selectedHashes()
  const commits = hashes.map((hash) => rows[indexByHash.get(hash) ?? -1])
  // While the log reloads (a filter changed), the selection is kept but its rows are not there yet.
  if (commits.some((commit) => !commit)) return null
  const n = hashes.length
  const single = n === 1 ? commits[0] : null
  const merges = commits.some((c) => c.parents.length > 1)
  const operation = repo.operation
  const hintBusy = operation ? t('hintOperation', { operation }) : undefined
  const rewriteHint = hintBusy ?? rewriteBlocker(hashes, false)
  const rewriteOff = Boolean(rewriteHint)
  const fixupHint = operation ? rewriteHint : rewriteBlocker(hashes, n === 1)

  const entries: MenuEntry[] = [
    { label: t('cmCopyRevision', { count: n }), key: 'commitCopy', icon: 'copy', run: copyHashes },
    {
      label: t('cmCherryPick'),
      key: 'commitCherryPick',
      icon: 'cherry',
      disabled: Boolean(operation) || (!isFiltered() && hashes.some((hash) => reachable.has(hash))) || merges,
      hint: hintBusy ?? (merges ? t('hintCherryMerge') : t('hintInCurrent')),
      run: () => void cherryPick(scope, hashes)
    },
    {
      label: t('cmCreatePatch'),
      key: 'commitPatch',
      icon: 'patch',
      disabled: merges,
      hint: t('hintPatchMerge'),
      run: () => void createPatch(scope, hashes)
    },
    'separator',
    { label: t('checkoutRevision'), key: 'commitCheckout', icon: 'checkout', disabled: !single || Boolean(operation), hint: hintBusy ?? t('hintSelectOne'), run: () => void moveHead(scope, { kind: 'checkout', target: single!.hash, detach: true }, t('checkingOutBare')) }
  ]
  if (single) {
    for (const label of refLabels(single.refs, repo.head.branch)) {
      if (label.kind === 'local' && !label.current) {
        const name = label.refs[0]
        entries.push({ label: t('checkoutQuoted', { name }), disabled: Boolean(operation), hint: hintBusy, run: () => void moveHead(scope, { kind: 'checkout', target: name }, t('checkingOut', { name })) })
      } else if (label.kind === 'remote') {
        const name = label.text.slice(label.text.indexOf('/') + 1)
        if (!refs?.locals.some((l) => l.name === name)) {
          entries.push({ label: t('checkoutQuotedAs', { remote: label.text, name }), disabled: Boolean(operation), hint: hintBusy, run: () => void moveHead(scope, { kind: 'checkout', target: name, track: `refs/remotes/${label.text}` }, t('checkingOut', { name })) })
        }
      }
    }
  }
  entries.push(
    'separator',
    {
      label: t('cmResetHere'),
      key: 'commitReset',
      icon: 'reset',
      disabled: !single || Boolean(operation),
      hint: hintBusy ?? t('hintSelectOne'),
      run: () => void reset(scope, single!.hash)
    },
    {
      label: t('cmRevert', { count: n }),
      key: 'commitRevert',
      icon: 'revert',
      disabled: Boolean(operation) || merges,
      hint: hintBusy ?? t('hintRevertMerge'),
      run: () => void revert(scope, hashes)
    },
    {
      label: t('cmUndoCommit'),
      key: 'commitUndo',
      icon: 'undo',
      disabled: !single || single.hash !== repo.head.hash || Boolean(operation),
      hint: hintBusy ?? t('hintOnlyLatest'),
      run: () => void undoCommit(scope, single!.hash)
    },
    'separator',
    { label: t('cmEditMessage'), key: 'commitReword', icon: 'edit', disabled: !single || rewriteOff, hint: rewriteHint ?? t('hintSelectOne'), run: () => void reword(scope, single!.hash) },
    { label: n > 1 ? t('cmFixupMany') : t('cmFixupPrev'), key: 'commitFixup', icon: 'fixup', disabled: Boolean(fixupHint), hint: fixupHint, run: () => void fixup(scope, hashes) },
    { label: t('cmSquash'), key: 'commitSquash', icon: 'squash', disabled: n < 2 || rewriteOff, hint: rewriteHint ?? t('hintSelectTwo'), run: () => void squash(scope, hashes) },
    { label: t('cmDrop', { count: n }), key: 'commitDrop', icon: 'drop', disabled: rewriteOff, hint: rewriteHint, run: () => void drop(scope, hashes) },
    {
      label: t('cmRebase'),
      key: 'commitRebase',
      icon: 'rebase',
      disabled: !single || rewriteOff,
      hint: rewriteHint ?? t('hintSelectOne'),
      run: () => void rebaseFrom(scope, single!.hash)
    },
    'separator',
    { label: t('cmNewBranch'), key: 'commitBranch', icon: 'branch', disabled: !single, hint: t('hintSelectOne'), run: () => void newBranch(scope, single!.hash) },
    { label: t('cmNewTag'), key: 'commitTag', icon: 'tag', disabled: !single, hint: t('hintSelectOne'), run: () => void newTag(scope, single!.hash) }
  )
  return entries
}

// ---------- Toolbar & host events ----------

// A refresh that finds nothing new changes nothing on screen: say it ran.
// The icon turns while a refresh asked here runs, not the button with its hover plate; a click during one queues another.
let refreshClicks = 0
refreshButton.addEventListener('click', () => {
  refreshClicks++
  refreshButton.classList.add('loading')
  void refreshAll()
    .then(() => repo && !loadError && showBanner(t('refreshed'), 'success'))
    .finally(() => {
      if (--refreshClicks === 0) refreshButton.classList.remove('loading')
    })
})
/** A result from the network, with the backup a force push made and git's own warnings, one per line, as after any other change. */
const showNetworkResult = (root: string, result: ActionResult, actions: { label: string; run: () => void }[] = []) =>
  showBanner(
    about(root, [[result.message, result.backup && t('backupMade', { name: result.backup })].filter(Boolean).join(' '), ...(result.gitWarnings ?? [])].join('\n')),
    result.ok ? 'success' : 'error',
    actions,
    Boolean(result.gitWarnings?.length)
  )

/** Runs a fetch or push with `button` off until git ends, and shows what `show` makes of the result. */
async function networkRun<R extends ActionResult>(button: HTMLButtonElement, call: (id: string) => Promise<R>, show: (result: R) => void): Promise<void> {
  const id = late.start()
  button.disabled = true
  let waiting = false
  try {
    const result = await call(id)
    late.end(id)
    show(result)
  } catch (error) {
    // git still runs after Orca's timeout: the button stays off until its result comes, as a second run would be refused.
    if (timedOut(error)) {
      waiting = awaitLate(id, (result) => {
        button.disabled = false
        show(result as R)
      })
    } else {
      late.end(id)
      showBanner(errorMessage(error), 'error')
    }
  } finally {
    if (!waiting) button.disabled = false
  }
}

fetchButton.addEventListener('click', () => {
  if (!repo) return
  const root = repo.root
  void networkRun(fetchButton, (id) => api.fetch(root, id), (result) => showNetworkResult(root, result))
})

/** What pushing the current branch would send; null (and a banner) when it cannot be pushed. */
async function pushPlan(root: string): Promise<PushPlan | null> {
  try {
    const check = await api.pushCheck(root)
    if (check.ok) return check.plan
    showBanner(check.reason, 'error')
  } catch (error) {
    showBanner(errorMessage(error), 'error')
  }
  return null
}

/** Push of the current branch: a dialog shows what goes where; a remote that has diverged offers a force push with lease. */
async function push(): Promise<void> {
  if (!repo) return
  const root = repo.root
  const plan = await pushPlan(root)
  if (!plan) return
  if (!plan.publish && !plan.count) return showBanner(t('pushNothing', { target: `${plan.remote}/${plan.remoteBranch}` }), 'info')
  const choice = await pushDialog(plan)
  if (!choice) return
  const request: PushRequest = { branch: plan.branch, hash: plan.hash, ...choice, setUpstream: plan.publish }
  await networkRun(pushButton, (id) => api.push(root, request, id), (result) =>
    showNetworkResult(root, result, result.diverged && root === repo?.root ? [{ label: t('pushForce'), run: () => void forcePush(root, request) }] : [])
  )
}

/**
 * After a diverged push of `pushed`: what the remote would lose, a backup of its tip, and a push of the same commit that
 * holds only while the remote is where it was seen. A branch that moved since sends nothing its dialog did not list.
 */
async function forcePush(root: string, pushed: PushRequest): Promise<void> {
  const plan = await pushPlan(root)
  if (!plan) return
  if (plan.hash !== pushed.hash || plan.branch !== pushed.branch || plan.remote !== pushed.remote || plan.remoteBranch !== pushed.remoteBranch) return showBanner(t('repoChanged'), 'error')
  const target = `${plan.remote}/${plan.remoteBranch}`
  const backup = await offerBackup(root, target, plan.remoteTip)
  if (!(await confirm(t('forcePushTitle', { target }), forcePushWarning(plan, target), t('btnForcePush'), true, backup))) return
  const saved = backup?.value()
  const request: PushRequest = {
    branch: plan.branch,
    hash: plan.hash,
    remote: plan.remote,
    remoteBranch: plan.remoteBranch,
    setUpstream: false,
    force: { expect: plan.remoteTip },
    ...(saved ? { backup: saved } : {})
  }
  await networkRun(pushButton, (id) => api.push(root, request, id), (result) => showNetworkResult(root, result))
}

pushButton.addEventListener('click', () => void push())
/** Opens the Diff tab by `open`; why it did not, in the banner. */
async function openTab(open: () => Promise<{ ok: boolean; reason?: string }>): Promise<void> {
  try {
    const result = await open()
    if (!result.ok) showBanner(result.reason ?? t('openDiffFailed'), 'error')
  } catch (error) {
    showBanner(errorMessage(error), 'error')
  }
}

/** Makes `path` the current file of the Files section, its folders open and scrolled to, if this selection changes it. */
function markCurrentFile(path: string): void {
  if (!selectionFiles.some((file) => file.path === path)) return
  currentFile = path
  rememberView()
  const results = fileSearchResults
  if (!fileQuery.text || (results && orderedFiles(results.tree).some((file) => file.path === path))) {
    const folders = results?.expanded ?? openFolders
    for (const dir of dirPaths(results?.tree ?? fileTree)) if (path.startsWith(`${dir}/`)) folders.add(dir)
  }
  drawFiles()
  filesPane.querySelector('.ft-row.current')?.scrollIntoView({ block: 'nearest' })
}

// The Diff tab stepped to another file: highlight it here too, if it is still in this selection. No diff.open: it is already shown.
orca.plugin.on('diff.current', ({ root, path, working }: { root: string; path: string; working?: true }) => {
  if (root !== repo?.root) return
  changes.current(working ? path : null)
  if (!working) markCurrentFile(path)
})

// The Diff tab opened a review note in its own commit: select that commit and its file here, leaving the keyboard where it is.
orca.plugin.on('commit.reveal', ({ root, hash, path }: { root: string; hash: string; path: string }) => {
  if (root === repo?.root && !reviewing) void revealCommit(hash, { focus: false, file: path })
})

// The Diff tab opened a thread in the whole branch: the panel leaves its view; the worker already showed the tab.
orca.plugin.on('review.view', ({ root }: { root: string }) => {
  if (root !== repo?.root || !reviewing) return
  reviewView = null
  viewBase = null
  tabBehind = false
  rememberView()
  renderViewBar()
  void loadReviewFiles(false)
})

// ---------- Keyboard ----------

/** 0: the Diff tab as it was left, or, if this repository has none yet, the current file of the selection. */
async function goToDiff(): Promise<void> {
  if (!repo) return
  try {
    const result = await api.focusDiff(repo.root)
    if (result.ok) return
    if (result.reason) return showBanner(result.reason, 'error')
  } catch (error) {
    return showBanner(errorMessage(error), 'error')
  }
  // Wait for the current selection or the HEAD snapshot the panel is restoring.
  if ((reviewing || selected.size) && !selectionFiles.length) await filesLoad
  if (!selectionFiles.length) return showNotice(t(reviewing ? 'reviewNoChanges' : 'filesPlaceholder'))
  openFile(Math.max(0, selectionFiles.findIndex((file) => file.path === currentFile)))
}

function showKeys(): void {
  const group = (title: string, scope: KeyScope) =>
    h('div', { class: 'keys' }, h('h3', null, title), ...KEYS.filter((k) => k.scope === scope).map((k) => h('div', { class: 'key' }, h('kbd', null, k.shown), h('span', null, t(k.label)))))
  const nav = (['keysNavArrows', 'keysNavEnter', 'keysNavSpace', 'keysNavEsc'] as const).map((key) => h('div', { class: 'key' }, h('span', null, t(key))))
  void dialog<null>({
    title: t('keyHelp'),
    body: [
      h('p', { class: 'keys-note' }, t('keysRule')),
      group(t('keysAnywhere'), 'anywhere'),
      group(t('sectionBranches'), 'branches'),
      group(t('sectionCommits'), 'commits'),
      group(t('sectionFiles'), 'files'),
      group(t('keyDiffTab'), 'diff'),
      h('p', { class: 'keys-note' }, t('keysDiffNote')),
      h('div', { class: 'keys' }, h('h3', null, t('keysNav')), ...nav)
    ],
    buttons: [{ label: t('dismiss'), value: null }]
  })
}

const treeStop = (container: HTMLElement) => container.querySelector<HTMLElement>('[role=treeitem][tabindex="0"]')

/** The branch or tag a row of the branch tree stands for, by its `data-key` (the full ref). */
function refByFull(full: string | undefined): MenuRef | null {
  if (!refs || !full) return null
  if (full === 'HEAD') return refs.head.hash ? { name: 'HEAD', full: 'HEAD', hash: refs.head.hash, kind: 'head' } : null
  const local = refs.locals.find((r) => r.full === full)
  if (local) return { ...local, kind: 'local' }
  const remote = refs.remotes.find((r) => r.full === full)
  if (remote) return { ...remote, kind: 'remote' }
  const tag = refs.tags.find((r) => r.full === full)
  return tag ? { ...tag, kind: 'tag' } : null
}

/** The menu a letter or Space acts on: the selected commits, or the branch row with focus (a folder row has none). */
function areaMenu(id: SectionId) {
  if (reviewing) return null
  if (id === 'commits') {
    const entries = commitEntries()
    // A selection whose rows are not there yet: the log is reloading after a filter changed.
    if (!entries && selected.size) return t('logLoading')
    const rect = viewport.getBoundingClientRect()
    return entries && { entries, x: rect.left + 40, y: rect.top + Math.max(0, rowTop(cursor + 1) - viewport.scrollTop), restore: viewport }
  }
  if (id !== 'branches') return null
  const row = document.activeElement
  if (!(row instanceof HTMLElement) || !tree.contains(row) || !row.matches('[role=treeitem]:not([aria-expanded])')) return null
  const ref = refByFull(row.dataset.key)
  const entries = ref && branchEntries(ref)
  const rect = row.getBoundingClientRect()
  return entries && { entries, x: rect.left + 40, y: rect.bottom, restore: row }
}
const area = (id: SectionId, target: () => HTMLElement | null, search?: HTMLInputElement) => {
  const { root, body, toggle } = column.section(id)
  return { root, body, toggle, target, search }
}
mountPanelKeys({
  areas: {
    branches: area('branches', () => treeStop(tree), treeSearch),
    changes: area('changes', () => treeStop(column.section('changes').body)),
    commits: area('commits', () => viewport, searchInput),
    files: area('files', () => treeStop(filesPane), filesSearch.input),
    details: area('details', () => detailsPane.querySelector<HTMLElement>('.cl-head'))
  },
  isOpen: (id) => !activeSections().collapsed[id],
  // The header's own click: it saves the layout too.
  toggle: (id) => column.section(id).header.click(),
  menu: areaMenu,
  notice: showNotice,
  run: {
    refresh: () => refreshButton.click(),
    fetch: () => fetchButton.click(),
    push: () => pushButton.click(),
    help: showKeys,
    diff: () => void goToDiff(),
    // A filter's key opens it; pressed again once it is set, it clears it.
    filterBranch: () => (filter.branches?.length ? filterBar.clear[0]() : filterBar.elements[0].click()),
    filterUser: () => (filter.users?.length ? filterBar.clear[1]() : filterBar.elements[1].click()),
    filterDate: () => (filter.since || filter.until ? filterBar.clear[2]() : filterBar.elements[2].click()),
    filterPaths: () => (filter.paths?.length ? filterBar.clear[3]() : filterBar.elements[3].click()),
    regex: () => regexToggle.click(),
    matchCase: () => caseToggle.click(),
    fileRegex: () => filesSearch.regex.click(),
    fileMatchCase: () => filesSearch.matchCase.click(),
    folders: () => setAllFolders()
  }
})

orca.plugin.on('action.done', ({ id, result }: { id: string; result: BranchActionResult }) => late.done(id, result))

// What the worker before this one ran is never posted: stop saying git is still running.
orca.plugin.on('worker.started', () => {
  if (late.restart()) showBanner(t('workerRestarted'), 'error')
  // A late fetch or push it kept the button off for is never posted either.
  fetchButton.disabled = false
  pushButton.disabled = false
  changes.restarted()
  // The watcher went with the worker Orca stopped: the new one watches the repository again, or the log stops following it.
  if (repo) void api.watch(repo.root).catch(() => undefined)
  // An agent that stopped while no worker ran told nobody.
  void changes.load()
})

orca.plugin.on('notes.changed', ({ root }: { root: string }) => {
  if (root === repo?.root) changes.notes()
})
orca.plugin.on('changes.committed', ({ root, message }: { root: string; message: string }) => changes.committed(root, message))
let changesTimer: ReturnType<typeof setTimeout> | undefined
orca.plugin.on('changes.changed', ({ root }: { root: string }) => {
  if (root !== repo?.root) return
  clearTimeout(changesTimer)
  changesTimer = setTimeout(() => void changes.load(), 150)
})

orca.plugin.on('repo.changed', ({ root }: { root: string }) => {
  if (root === repo?.root) {
    detailsCache.clear()
    scheduleRefresh()
  }
})

// The first event is the current context (already handled by start()); later ones mean focus moved.
let lastContext: string | null = null
orca.on('workspace.changed', ({ context }: { context: { workspaceId?: string; branch: string; displayName: string } | null }) => {
  // The id (host API 1.7) tells apart workspaces that share a name and branch.
  const key = context ? `${context.workspaceId ?? ''}\n${context.displayName}\n${context.branch}` : ''
  const first = lastContext === null
  if (key === lastContext) return
  lastContext = key
  if (!first) void start()
})

let lastFocusRefresh = 0
addEventListener('focus', () => {
  if (Date.now() - lastFocusRefresh < 3000) return
  lastFocusRefresh = Date.now()
  // Without a repository (none in the workspace, or the worker failed to answer) the workspace is looked at again; not while
  // it offers a choice, whose button the focusing click is pressing.
  if (repo) scheduleRefresh(50)
  else if (!choices.length) void start()
})

renderEmpty()
void start()
