// The Diff tab: the file the sidebar opened, with the other files of its selection one arrow away.
import type { DiffTabState } from '../shared/protocol.ts'
import { api, errorMessage, orca } from './api.ts'
import { mountDiff, showDiffPlaceholder, type DiffMode } from './diff.ts'
import { h } from './dom.ts'
import { revealToDo } from './revealonce.ts'
import { pickLocale, setLocale, t } from '../shared/i18n.ts'

setLocale(pickLocale(orca.locale))

// The code's colors follow the `diffColors` setting (styles.css keys its palettes on this attribute); a change applies at once.
// WebStorm unless the setting says Orca: diff.html starts with WebStorm too, so the code never flashes the other palette.
const applyColors = () =>
  void orca.settings
    .get()
    .then((settings) => (document.documentElement.dataset.diffColors = settings.diffColors === 'orca' ? 'orca' : 'webstorm'))
    .catch(() => undefined)
applyColors()
orca.settings.onDidChange(({ key }) => key === 'diffColors' && applyColors())

type Typography = { cssFontFamily: string; fontSize: number; fontWeight: string; lineHeight: number; fontLigatures: boolean }
/** Orca's file editor font: its size for both palettes (Ctrl with plus, minus or the wheel changes it in Orca), the rest for the Orca colors. Monaco reads a line height under 8 as a multiple of the font size and 0 as its own default. */
const applyTypography = (font: Typography) => {
  const style = document.documentElement.style
  style.setProperty('--editor-font', font.cssFontFamily)
  style.setProperty('--editor-size', `${font.fontSize}px`)
  style.setProperty('--editor-weight', font.fontWeight)
  if (font.lineHeight >= 8) style.setProperty('--editor-line', `${font.lineHeight}px`)
  else if (font.lineHeight > 0) style.setProperty('--editor-line', String(font.lineHeight))
  else style.removeProperty('--editor-line')
  style.setProperty('--editor-ligatures', font.fontLigatures ? 'normal' : 'none')
}
if (orca.host.has('editor.readTypography')) {
  orca.host.call('editor.readTypography').then(applyTypography, () => undefined)
  orca.on('editor.typography.changed', (font: Typography) => (view ? view.keepPlace(() => applyTypography(font)) : applyTypography(font)))
}

const PREFS_KEY = 'git-log.prefs.diff'

interface Prefs {
  diffMode?: DiffMode
  diffWholeFile?: boolean
  /** Long lines wrap; off (the default) each half scrolls sideways. */
  diffWrap?: boolean
  /** The agent the notes were last sent to. */
  noteAgent?: string
}

/** What localStorage keeps under `key` as JSON; null when nothing or not JSON. */
function readJson<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

const prefs: Prefs = { ...readJson<Prefs>(PREFS_KEY) }

const app = document.getElementById('app')!
/** The repository this tab belongs to, from its anchor file. */
let root: string | null = null
let view: ReturnType<typeof mountDiff> | null = null
/** The opening `view` shows. */
let shownOpen: string | null = null
/** The files of an opening against the working copy: read again, they may be others. */
let shownFiles: string | null = null
/** The worker has a newer opening than `view`, which holds a note the user is writing: it shows once the editor closes. */
let waiting = false
let token = 0

/** Shows what the worker keeps for this tab's repository; the placeholder when it keeps nothing. */
async function show(): Promise<void> {
  const mine = ++token
  let state: DiffTabState | null = null
  let error: string | null = null
  try {
    state = root ? await api.diffState(root) : null
  } catch (caught) {
    error = errorMessage(caught)
  }
  if (mine !== token) return
  // The same opening read again (a new tab reads when it starts and on diff.show): the view stays, so its scroll to the note still comes.
  if (view && state && state.open === shownOpen) {
    // What is being written stays under the version it is about: the files are read again once the editor closes.
    if (state.working && view.notes?.writing()) {
      waiting = true
      return
    }
    if (waiting) view.notes?.hold(t('diffOpenWaits'), false)
    waiting = false
    // The working copy has no commit to hold it still: another list of files is drawn anew, the same one reads its file again.
    if (!state.working) return
    if (JSON.stringify(state.files) === shownFiles) return void view.reload()
  }
  const before = view && state?.working && state.open === shownOpen ? view.place() : undefined
  // What the user typed is not dropped for another opening (a click in Files or on a note of another commit): the view stays and says why.
  // Waiting first: hold() may step the view to the editor's file, and that step must not reach the worker.
  waiting = view !== null
  if (waiting && view!.notes?.hold(t('diffOpenWaits'), !(state?.review || state?.working))) return
  waiting = false
  view?.dispose()
  view = null
  if (error) app.replaceChildren(h('div', { class: 'diff-view' }, h('div', { class: 'diff-note error' }, error)))
  else if (!state) showDiffPlaceholder(app)
  else {
    // The last opening whose note this tab scrolled to: a second read of it (diff.show, a reload of the frame) does not scroll again.
    const revealed = `git-log.revealed.${state.root}`
    const reveal = revealToDo(state, localStorage.getItem(revealed))
    const wholeFile = Boolean(prefs.diffWholeFile)
    // Orca makes the tab anew each time it is shown again: the same opening and file open where the frame before left them.
    const place = `git-log.scroll.${state.root}`
    const left = readJson<{ open?: string; index?: number; whole?: boolean; top?: number }>(place)
    const scroll = before ? (before.path === state.files[state.index]?.path ? before.top : undefined) : !reveal && left?.open === state.open && left.index === state.index && left.whole === wholeFile && typeof left.top === 'number' ? left.top : undefined
    view = mountDiff(app, {
      root: state.root,
      review: state.review, working: state.working, branch: state.branch, head: state.head, view: state.view, historical: state.historical, source: state.reveal, list: state.list, reason: state.reason,
      files: state.files,
      index: state.index,
      mode: prefs.diffMode ?? (innerWidth < 1100 ? 'unified' : 'split'),
      wholeFile,
      wrap: Boolean(prefs.diffWrap),
      onPrefs: (mode, wholeFile, wrap) => {
        prefs.diffMode = mode
        prefs.diffWholeFile = wholeFile
        prefs.diffWrap = wrap
        localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
      },
      noteAgent: prefs.noteAgent,
      onNoteAgent: (agent) => {
        prefs.noteAgent = agent
        localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
      },
      // The worker keeps the index (a recreated tab opens on this file) and tells the sidebar; not while a newer opening waits, whose files the worker holds.
      onIndex: (index) => {
        if (!waiting) void api.diffIndex(state.root, index, state.open, state.working && state.files[index]?.path).catch(() => undefined)
      },
      onEditorClosed: () => {
        if (waiting) void show()
      },
      reveal: reveal ?? undefined,
      scroll,
      onScroll: (top, index, whole) => {
        try {
          localStorage.setItem(place, JSON.stringify({ open: state.open, index, whole, top }))
        } catch {
          // A refused localStorage only costs the place.
        }
      }
    })
    shownOpen = state.open
    shownFiles = state.working ? JSON.stringify(state.files) : null
    if (reveal) localStorage.setItem(revealed, state.open)
  }
}

async function start(): Promise<void> {
  // Orca makes the frame anew each time the tab is shown again, and a stopped worker starts first: not a blank tab meanwhile.
  app.replaceChildren(h('div', { class: 'diff-view' }, h('div', { class: 'diff-note muted' }, t('diffLoading'))))
  try {
    const anchor = JSON.parse((await orca.document!.get()).content.text ?? '{}')
    root = typeof anchor?.root === 'string' ? anchor.root : null
  } catch {
    root = null
  }
  if (root) void api.watch(root).catch(() => undefined)
  await show()
}

orca.plugin.on('diff.show', (payload: { root: string }) => {
  if (root && payload.root === root) void show()
})

// Only an opening against the working copy can have become another one.
const rereadWorking = () => shownFiles !== null && void show()
orca.plugin.on('changes.changed', (payload: { root: string }) => {
  if (root && payload.root === root) rereadWorking()
})
// An agent may have stopped while no worker ran: the one that starts then has nobody to tell.
orca.plugin.on('worker.started', rereadWorking)
addEventListener('focus', rereadWorking)

orca.plugin.on('notes.changed', (payload: { root: string }) => {
  if (root && payload.root === root) void view?.notes?.load()
})

void start()
