// Review notes in the Diff tab: the selection and its button, the editor, the threads under their lines and the list of all notes.
import type { FileDiff, NoteDraft, NoteImage, NoteMessage, NotePoint, NoteResult, NoteSide, NoteVerdict, ReviewNote, SelectionFile, SessionAgent, SessionTarget, ViewRange } from '../shared/protocol.ts'
import { t, type MessageKey } from '../shared/i18n.ts'
import { WORKTREE } from '../shared/changes.ts'
import { draftCoordinates, lastAnswer, MAX_BODY, MAX_IMAGES, MAX_QUOTE, MAX_REVIEW_SKILLS, neverSent, noteBlob, noteFileIndex, stateOf, unsentOf } from '../shared/notes.ts'
import { api, copyText, errorMessage, orca } from './api.ts'
import type { DiffMode } from './diff.ts'
import { h, icon, ICONS } from './dom.ts'
import { fullDate, hhmm, relativeDate, shortHash } from './format.ts'
import { markRange } from './highlight.ts'
import { disposeImages, thumbnail, uploadImage } from './images.ts'
import { mdDom } from './markdown.ts'
import { closePopups, showMenu, showPopover, type MenuEntry } from './menu.ts'
import { active, authorOf, anchor, continues, coveredRange, marksUnsent, notesText, pickSide, placedSide, showsVerdict, sideLines, unsent, whereOf } from './notemodel.ts'
import { readDrafts, writeDraft, type ReviewDraft as Draft } from './reviewdrafts.ts'
import { browseDir, skillName, skillSuggestions } from './skillmodel.ts'

export interface NotesView {
  /** The header buttons: Notes (N) with the threads not resolved, Review skills, and Send to an agent (N) while a thread is unsent. */
  buttons: HTMLElement[]
  openList(): Promise<void>
  /** The rows that follow the row of `line` on `side`: the cards of the notes that end there, and the editor when it is open there. */
  rowsAfter(side: NoteSide, line: number, mode: DiffMode): HTMLElement[]
  /** The cell's HTML with the notes' ranges wrapped in <span class="note-mark">. */
  mark(html: string, side: NoteSide, line: number, length: number): string
  /** Each render, before its rows are built: the container of the rows and what it shows. */
  attach(lines: HTMLElement, diff: FileDiff, file: SelectionFile, mode: DiffMode): void
  /** Loads the notes of the repository, and with them the answers the worker reads; a failure or a warning shows in the Notes list. */
  load(): Promise<void>
  /** Shows the file of this tab the note `id` shows in and scrolls to its card, as a click on it in the list does; call it once the file is shown. Before a list of notes is applied it waits for one. */
  reveal(id: string): void
  /** Ctrl+Shift+A: opens the editor on the current selection; false when there is none to note. */
  addFromSelection(): boolean
  /** Flushes the draft before changing views. True while storage, a save, or an unfinished upload needs the editor to stay. */
  hold(reason: string, editorOnly?: boolean): boolean
  /** Opens again the editor a frame before this one left with typed text, in its file, once the notes are loaded; call it once the file is shown. */
  restore(): void
  /** The notes of the diff shown, oldest first. */
  visible(): ReviewNote[]
  /** A note, a reply or an edit is open. */
  writing(): boolean
  dispose(): void
}

/** Where a note goes: everything of a draft but its text and images. */
type Anchor = Omit<NoteDraft, 'body' | 'images'>
/** `file`: the index of the file it was opened in, which a thread carried there is not tied to by its blob. */
/** `version`: the commit the draft was typed on, kept as its draft moves to other views. */
type Editor = { anchor: Anchor; original: Anchor; branch?: string; detached: boolean; id?: string; message?: string; start: string; images: NoteImage[]; sending: string[]; el: HTMLElement; area: HTMLTextAreaElement; error: HTMLElement; end: HTMLElement; file: number; draft?: string; version?: string }

const typed = (e: Editor) => e.area.value !== e.start || (e.message === undefined && e.images.length > 0) || e.sending.length > 0

const newDraftKey = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('')

// Serialize index writes across replacement views of the same Diff frame.
let draftIndexWrite = Promise.resolve()

const VERDICT: Record<NoteVerdict, MessageKey> = { answered: 'noteAnswered', confirmed: 'noteConfirmed', refuted: 'noteRefuted', unclear: 'noteUnclear' }

/** Opens a link of a note or an answer outside Orca: http, https and mailto only, whatever the markdown let through. */
function openLink(url: string): void {
  let protocol: string
  try {
    protocol = new URL(url).protocol
  } catch {
    return
  }
  if (protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:') orca.shell?.openExternal(url).catch(() => undefined)
}

const label = (key: MessageKey, tone = '') => h('span', { class: `d-label ${tone}` }, t(key))
const tool = (name: keyof typeof ICONS, key: MessageKey, run: () => void) => h('button', { class: 'tool', title: t(key), 'aria-label': t(key), onclick: run }, icon(name))
/** A thread's action that says what it does: an outlined button with its icon and its label. */
const action = (name: keyof typeof ICONS, key: MessageKey, run: () => void) => h('button', { class: 'tool d-note-action', onclick: run }, icon(name), h('span', null, t(key)))

/**
 * Delete, asked once more in place as Delete all is: the first press arms the button (the destructive look; its label and,
 * with `text`, its text say Press again to delete), the second runs `run`. Leaving the button, Esc or a redraw disarms it.
 */
function dropTool(key: MessageKey, run: () => void, text = true): HTMLElement {
  const words = h('span', null, t('noteDeleteConfirm'))
  const armed = () => button.classList.contains('armed')
  const arm = (on: boolean) => {
    button.classList.toggle('armed', on)
    button.title = button.ariaLabel = t(on ? 'noteDeleteConfirm' : key)
    // Before the icon: the icon stays where the first press found it.
    if (text && on) button.prepend(words)
    else words.remove()
  }
  const button = tool('drop', key, () => {
    if (!armed()) return arm(true)
    arm(false)
    run()
  })
  button.onblur = () => arm(false)
  button.onkeydown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !armed()) return
    event.preventDefault()
    event.stopPropagation()
    arm(false)
  }
  return button
}

/** The verdict of an agent's message and Fixed. */
const verdict = (m: NoteMessage): HTMLElement[] => (m.verdict ? [label(VERDICT[m.verdict], m.verdict), ...(m.fixed ? [label('noteFixed', 'fixed')] : [])] : [])

/** The state of a thread: resolved, sent and not answered, not sent, or the verdict of the agent's last answer. */
function labels(n: ReviewNote): HTMLElement[] {
  const state = stateOf(n)
  const answer = lastAnswer(n)
  if (state === 'answered' && answer) return verdict(answer)
  if (state === 'waiting') return [h('span', { class: 'd-label' }, icon('clock'), t('noteSent'))]
  return state === 'resolved' ? [label('noteResolve', 'resolved')] : state === 'unsent' ? [label('noteUnsent')] : []
}

/** Outdated, with the commit that changed its lines in the tip when it is known; `named` says that commit in the text too. */
const outdatedLabel = (n: ReviewNote, named: boolean) =>
  h('span', { class: 'd-label outdated', title: n.changedBy ? t('noteOutdatedByTip', { rev: shortHash(n.changedBy) }) : n.working ? t('noteOutdatedWorkingTip') : t('noteOutdatedTip', { rev: shortHash(n.rev) }) },
    named && n.changedBy ? t('noteOutdatedBy', { rev: shortHash(n.changedBy) }) : t('noteOutdated'))

/** A key of the editor and what it does: Enter save. The spaces are for the field's description, which reads this line; the flex gaps draw them. */
const key = (name: string, what: MessageKey) => h('span', null, h('kbd', null, name), ' ', t(what), ' ')

/** Where a note is, in the head of its card: "Line 40 · new". */
const where = (n: Pick<ReviewNote, 'side' | 'start' | 'end'>) => h('span', { class: 'd-note-where' }, icon('noteText'), whereOf(n))

const firstLine = (text: string) => text.split('\n', 1)[0]
/** The worker's answer to a request for a HEAD or view the review no longer has. */
const stale = (error: unknown) => errorMessage(error) === t('reviewRangeChanged')
const lineSpan = (n: ReviewNote) => (n.start.line === n.end.line ? `${n.start.line}` : `${n.start.line}-${n.end.line}`)
/** A cell's text without the placeholder of an empty line. */
const cellText = (text: string) => text.replaceAll('\u200b', '')

/** A selection end as a line and column of `side`: in a cell of the side, else the start of its next line (`forward`) or the end of its previous one. */
function pointOf(lines: HTMLElement, node: Node, offset: number, side: NoteSide, forward: boolean): NotePoint | null {
  const own = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(`.d-code[data-${side}]`)
  if (own) {
    const before = document.createRange()
    before.setStart(own, 0)
    before.setEnd(node, offset)
    return { line: Number(own.dataset[side]), col: cellText(before.toString()).length }
  }
  const at = document.createRange()
  at.setStart(node, offset)
  const cells = Array.from(lines.querySelectorAll<HTMLElement>(`.d-code[data-${side}]`))
  if (!forward) cells.reverse()
  const cell = cells.find((c) => (forward ? at.comparePoint(c, 0) >= 0 : at.comparePoint(c, c.childNodes.length) <= 0))
  return cell ? { line: Number(cell.dataset[side]), col: forward ? 0 : cellText(cell.textContent ?? '').length } : null
}

/**
 * A path field that suggests the files and folders `browse` lists in the folder typed so far: ↑ / ↓ pick, Enter or Tab
 * take a suggestion (a folder opens in the field, a file goes to `take`), Done or Enter with none take the typed path,
 * or go to `cancel` when nothing is typed (there is no path to take); Esc goes to `cancel`. Only the answer to the latest lookup is shown: none while the one for what was just typed is on
 * its way. Its parts are placed by the caller.
 */
function pathField(options: {
  /** The id of the suggestion list. */
  id: string
  label: string
  browse(dir: string): Promise<{ dirs: string[]; files: string[] }>
  take(path: string): void
  /** Each change of the text, before its lookup. */
  typed(): void
  cancel?(): void
}): { input: HTMLInputElement; list: HTMLElement; done: HTMLButtonElement; start(): void; stop(): void } {
  /** The suggestions shown, the highlighted one, and the count of lookups: only the answer to the latest one is shown. */
  let items: string[] = []
  let index = 0
  let lookups = 0
  const list = h('div', { class: 'notes-suggest', id: options.id, role: 'listbox', 'aria-label': options.label })
  const input = h('input', {
    class: 'field',
    type: 'text',
    autocomplete: 'off',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': options.id,
    placeholder: options.label,
    'aria-label': options.label,
    oninput: () => {
      options.typed()
      lookUp()
    },
    onkeydown: onKey
  })
  /** The typed path; an empty field closes, as a press of Done with nothing chosen means. */
  const takeTyped = () => (input.value.trim() ? options.take(input.value) : options.cancel?.())
  const done = h('button', { class: 'btn', onclick: takeTyped }, t('skillDone'))

  function showItems(keepInView = false): void {
    list.replaceChildren(
      ...items.map((path, i) =>
        h(
          'div',
          {
            class: `notes-suggest-item${i === index ? ' on' : ''}`,
            role: 'option',
            'aria-selected': String(i === index),
            // A press keeps the focus in the field.
            onmousedown: (event: MouseEvent) => event.preventDefault(),
            onclick: () => pick(path)
          },
          path
        )
      )
    )
    input.setAttribute('aria-expanded', String(items.length > 0))
    if (keepInView) list.querySelector('.on')?.scrollIntoView({ block: 'nearest' })
  }

  /** No suggestions until the listing for what the field holds now comes: Enter meanwhile takes the typed path. */
  function lookUp(): void {
    items = []
    showItems()
    void suggest()
  }

  async function suggest(): Promise<void> {
    const mine = ++lookups
    const value = input.value
    let found: string[] = []
    try {
      found = skillSuggestions(value, await options.browse(browseDir(value)))
    } catch {
      found = []
    }
    if (mine !== lookups) return
    items = found
    index = 0
    showItems()
  }

  function onKey(event: KeyboardEvent): void {
    if (event.isComposing) return
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && items.length) {
      index = (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
      showItems(true)
    } else if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey && items.length)) {
      if (items.length) pick(items[index])
      else takeTyped()
    } else if (event.key === 'Escape' && options.cancel) {
      event.stopPropagation()
      options.cancel()
    } else return
    event.preventDefault()
  }

  /** A picked folder opens in the field; a picked file is taken. */
  function pick(path: string): void {
    if (!path.endsWith('/')) return options.take(path)
    input.value = path
    input.focus()
    lookUp()
  }

  return {
    input,
    list,
    done,
    /** Empties the field, focuses it and lists the folder of the repository. */
    start() {
      input.value = ''
      input.focus()
      lookUp()
    },
    /** Drops the answer of a lookup still on its way: the field is closed. */
    stop() {
      lookups++
    }
  }
}

export function mountNotes(options: {
  branch: string
  head: string
  /** The review view the files are of; absent for the whole branch. */
  view?: ViewRange & { count: number }
  /** The files are the uncommitted ones: a note is about the version shown, which has no commit. */
  working?: boolean
  historical?: boolean
  source?: string
  draftHost: HTMLElement
  root: string
  files: SelectionFile[]
  /** Redraws the rows, keeping the scroll position. */
  rerender(): void
  /** Shows `files[index]`, with the whole file when `whole`, then calls `then`. */
  show(index: number, whole: boolean, then: () => void): void
  /** The agent the notes were last sent to, and the call that remembers a new choice. */
  agent?: string
  onAgent(agent: string): void
  /** Called when the open editor closes: saved, cancelled, or its thread gone. */
  closed(): void
}): NotesView {
  const { root, files } = options
  // The worker takes a view as its two commits.
  const view = options.working ? { from: options.head, to: WORKTREE } : options.view && { from: options.view.from, to: options.view.to }
  /** The commit a draft typed here is on. */
  const version = options.view?.to ?? options.head
  let notes: ReviewNote[] = []
  let legacy: ReviewNote[] = []
  /** The notes of the diff shown, oldest first. */
  let shown: ReviewNote[] = []
  let container: HTMLElement | null = null
  let diff: FileDiff | null = null
  let file: SelectionFile | null = null
  /**
   * The open editor: a new note at `anchor`, a reply to the thread `id`, or the message `message` of the thread `id`, and
   * the text it started with; its images, and the names of those still being sent. Its element lives on across renders,
   * and the text and the images with it.
   */
  let editor: Editor | null = null
  /** The resolved threads opened from their one line. */
  const unfolded = new Set<string>()
  let saving = false
  /** A press in the rows is held: the selection is still being made. */
  let pressed = false
  let refill: (() => void) | null = null
  let closeList: (() => void) | null = null
  /** What the Notes list has to say: why the notes could not be loaded or the answers saved (until a load without it), and why a change was refused (until the list that shows it closes). */
  let warning = ''
  let refused = ''
  let loads = 0
  /** A list has been applied; until then a reveal waits in `pending`, as a load overtaken by a newer one applies none. */
  let applied = false
  let pending: string | null = null
  /** restore() came before the first list: it runs when that is applied. */
  let restoring = false
  const draftPlaces = new Map<string, { branch?: string; at?: Anchor; path?: string }>()
  let draftIndex = ''
  let held = false
  const editorOnly = () => options.draftHost.classList.contains('editor-only')
  /** The agent chosen last, first in the menu. */
  let lastAgent = options.agent

  const count = h('span', { class: 'review-count' })
  // An icon and the count, as the Diff tab's other tools; the name is in the tip and the label.
  const button = h('button', { class: 'tool review-btn', title: t('notesButtonTip'), onclick: () => void openList() }, icon('noteText'), count)
  const skillsButton = h('button', { class: 'tool review-btn', title: t('skillsTitle'), 'aria-label': t('skillsTitle'), onclick: () => void openSkills() }, icon('skills'))
  // A press would drop the selection the button is for.
  const addButton = h(
    'button',
    { class: 'tool note-add', title: t('noteAdd'), 'aria-label': t('noteAdd'), onmousedown: (event: MouseEvent) => event.preventDefault(), onclick: () => add() },
    icon('note'),
    h('span', null, t('noteAddShort'))
  )
  const sendCount = h('span', { class: 'review-count' })
  const sendButton = h(
    'button',
    { class: 'tool review-btn primary', title: t('notesSend', { count: 0 }), 'aria-label': t('notesSend', { count: 0 }), onclick: () => void openSend() },
    icon('send'),
    h('span', null, t('notesSendButton')),
    sendCount
  )
  const notices = () => [refused, warning].filter(Boolean)
  /** What Send all takes: the threads in the branch's code, and outdated ones never sent. */
  const sendable = (n: ReviewNote) => !n.outdated || neverSent(n)
  const syncCount = () => {
    const unresolved = active(notes.filter(n => !n.outdated)).length
    count.textContent = String(unresolved)
    // The label and the count read as one name, as the button's text said before it had a count of its own.
    button.ariaLabel = `${t('notesButton')} (${unresolved})`
    const said = notices()
    button.classList.toggle('notes-warn', said.length > 0)
    button.title = said.length ? said.join('\n') : t('notesButtonTip')
    const open = unsent(notes.filter(sendable)).length
    sendCount.textContent = String(open)
    sendButton.title = sendButton.ariaLabel = t('notesSend', { count: open })
    sendButton.style.display = open ? '' : 'none'
  }
  syncCount()
  // The rule of the panel's Files section: the file's blobs (those of the diff for M, A, D and R), none on a type change.
  // An uncommitted file has the blobs of the version just read.
  const blobOf = (side: NoteSide) => (!file ? undefined : !options.working ? noteBlob(file, side) : file.status === 'T' ? undefined : side === 'new' ? diff?.newBlob : diff?.oldBlob)

  function refresh(): void {
    if (editorOnly()) return
    syncCount()
    refill?.()
    // The redraw moves the editor's element: the control of it that had the focus (the text, the path field, a thumbnail) gets it back.
    const focused = document.activeElement
    const kept = editor && focused instanceof HTMLElement && editor.el.contains(focused) ? focused : null
    options.rerender()
    kept?.focus({ preventScroll: true })
  }

  function put(note: ReviewNote): void {
    const previous = notes.find(n => n.id === note.id)
    if (previous) notes = notes.map(n => n === previous ? { ...previous, messages: note.messages, resolvedAt: note.resolvedAt } : n)
    refresh()
    void load()
  }

  /** Shows why a change was refused: on the Notes button, and in the list. */
  function notify(text: string): void {
    refused = text
    syncCount()
    refill?.()
  }

  /** Asks the worker to show this tab at the current HEAD, with the view the panel has now: the tab names none. */
  const rebuild = () => {
    // The tab of the uncommitted files reads itself again when they change.
    if (!options.working) void api.refreshReviewDiff(root).catch(() => undefined)
  }
  async function load(): Promise<void> {
    const mine = ++loads
    let list: Awaited<ReturnType<typeof api.reviewNotes>> | undefined
    let said = ''
    try {
      // A whole-branch tab on a HEAD the branch has grown past is refused: its cards stay, with no error, and the tab asks to
      // be built anew on the new HEAD, as the panel does on the same answer (app.ts loadReviewNotes).
      await updateDraftPlaces().catch(error => { if (stale(error)) rebuild(); else said = errorMessage(error) })
      if (mine !== loads) return
      list = await api.reviewNotes(root, options.branch, options.head, view)
      said = [said, list.warning].filter(Boolean).join(' ')
    } catch (caught) {
      if (stale(caught)) rebuild()
      else said = t('notesLoadFailed', { error: errorMessage(caught) })
    }
    // Only the latest answer is shown, and none after dispose.
    if (mine !== loads) return
    if (list) {
      notes = list.notes
      legacy = list.legacy
      applied = true
    }
    warning = said
    refresh()
    if (applied && pending) {
      const id = pending
      pending = null
      revealNote(id)
    }
    if (applied && restoring) {
      restoring = false
      try { restoreDraft() } catch (error) { notify(errorMessage(error)) }
    }
  }

  function indexDrafts(list: Draft[]): Promise<void> {
    const paths = new Set<string>()
    for (const d of list) {
      const place = draftPlaces.get(d.key)
      if ((d.branch ?? place?.branch) !== options.branch) continue
      const match = place?.path ?? files.find(f => f.path === d.anchor.path || f.oldPath === d.anchor.path)?.path
      if (match) paths.add(match)
    }
    const imageIds = new Set(list.flatMap(d => d.images.map(i => i.id)))
    if (editor && typed(editor)) {
      for (const image of editor.images) imageIds.add(image.id)
      const activePath = files[editor.file]?.path
      if (editor.branch === options.branch && activePath) paths.add(activePath)
    }
    const images = [...imageIds].sort()
    const marked = [...paths].sort()
    const index = JSON.stringify([marked, images])
    if (draftIndex !== index) {
      draftIndex = index
      draftIndexWrite = draftIndexWrite.catch(() => {}).then(async () => {
        try { await api.draftPaths(root, options.branch, marked, images) }
        catch (error) { if (draftIndex === index) draftIndex = ''; throw error }
      })
    }
    return draftIndexWrite
  }

  async function updateDraftPlaces(): Promise<void> {
    const mine = loads
    const list = readDrafts(root)
    if (list.length) {
      const placements = await api.placeDrafts(root, options.branch, options.head, list.map(({ anchor, branch, version }) => ({ anchor, branch, version })), view)
      if (mine !== loads) return
      const current = readDrafts(root)
      list.forEach((d, i) => {
        const now = current.find(other => other.key === d.key)
        if (!now || now.branch !== d.branch || JSON.stringify(now.anchor) !== JSON.stringify(d.anchor)) return
        const place = placements[i]
        draftPlaces.set(d.key, { branch: place?.branch, path: place?.path, at: place?.at && { ...place.at, quote: d.anchor.quote } })
      })
    }
    await indexDrafts(readDrafts(root))
  }

  function indexActiveDraft(): void {
    try { void indexDrafts(readDrafts(root)).catch(error => notify(errorMessage(error))) }
    catch { /* Without the stored IDs, retain the worker's existing index. */ }
  }

  function storeDraft(key: string, draft: Draft | null): boolean {
    const list = writeDraft(root, key, draft)
    if (!list) { indexActiveDraft(); return false }
    if (!draft) draftPlaces.delete(key)
    void indexDrafts(list).catch(error => notify(errorMessage(error)))
    refill?.()
    return true
  }

  function keepDraft(e: Editor): boolean {
    let kept = true
    if (typed(e)) {
      const key = e.draft ?? newDraftKey()
      if (!e.detached) draftPlaces.set(key, { branch: e.branch, at: e.anchor, path: files[e.file]?.path })
      kept = storeDraft(key, {
        key, branch: e.branch, anchor: { ...draftCoordinates(e.original), quote: e.original.quote }, of: e.id ? { id: e.id, message: e.message } : undefined,
        text: e.area.value, start: e.start, images: e.images, version: e.version
      })
      if (kept) e.draft = key
      else if (!e.draft) draftPlaces.delete(key)
    } else if (e.draft) kept = storeDraft(e.draft, null)
    if (!kept) e.error.textContent = t('reviewDraftFull')
    else if (e.error.textContent === t('reviewDraftFull')) e.error.textContent = ''
    return kept
  }

  function resumeDraft(d: Draft, automatic = false): boolean {
    const place = draftPlaces.get(d.key)
    const owner = d.branch ?? place?.branch
    const thread = d.of && notes.find(n => n.id === d.of!.id && (!d.of!.message || n.messages.some(m => m.id === d.of!.message)))
    let index = -1
    if (owner === options.branch && !options.historical) {
      if (thread) index = shownIn(thread)
      else if (!d.of && place?.at) index = files.findIndex(f => f.path === place.path)
    }
    // Opening a frame restores the file already selected. Other drafts stay in its list until chosen.
    const selectedFile = index >= 0 ? files[index] === file : !!file && (file.path === d.anchor.path || file.oldPath === d.anchor.path)
    if (automatic && (owner !== options.branch || !selectedFile)) return false
    closeList?.()
    const detached = index < 0
    const show = () => openEditor(place?.at ?? d.anchor, d.of, d.text, d.images, d.start, d, detached)
    if (detached) show()
    else options.show(index, false, () => { show(); if (editor) showEditor(editor) })
    return true
  }

  function restoreDraft(): void {
    if (editor || options.historical) return
    try {
      for (const d of readDrafts(root).reverse()) if (resumeDraft(d, true)) return
    } catch { notify(t('reviewDraftFull')) }
  }

  function draftItems(): HTMLElement[] {
    let list: Draft[]
    try { list = readDrafts(root) }
    catch { return [h('p', { class: 'd-note-error' }, t('reviewDraftFull'))] }
    const visible = list.filter(d => {
      const owner = d.branch ?? draftPlaces.get(d.key)?.branch
      return !owner || owner === options.branch
    })
    if (!visible.length) return []
    return visible.reverse().map(d => {
      const unassigned = !d.branch && !draftPlaces.get(d.key)?.branch
      return h('div', { class: 'notes-item' },
        h('button', { class: 'notes-open', title: t('reviewDraftResume'), onclick: () => resumeDraft(d) },
          h('span', { class: 'notes-where' }, h('span', { class: 'path' }, d.anchor.path), unassigned ? label('reviewLegacy') : null),
          h('span', null, firstLine(d.text)), ...d.images.map(i => h('span', { class: 'muted' }, i.name))),
        dropTool('reviewDraftDelete', () => {
          if (editor?.draft === d.key) { closeEditor(); return }
          if (!storeDraft(d.key, null)) notify(t('reviewDraftFull'))
          else if (held && editor && !saving && !editor.sending.length && keepDraft(editor)) { held = false; options.closed() }
        }, false))
    })
  }

  /** Reveal after the current review list and its anchor projections have arrived. */
  function revealNote(id: string): void {
    pending = applied ? null : id
    if (pending) return
    const note = [...notes, ...legacy].find(n => n.id === id)
    const index = note ? shownIn(note) : -1
    if (index >= 0) reveal(index, id)
  }

  /** Removes deleted threads while preserving any unfinished reply for reanchoring. */
  function forget(ids: string[]): void {
    notes = notes.filter((n) => !ids.includes(n.id))
    legacy = legacy.filter((n) => !ids.includes(n.id))
    if (editor?.id && ids.includes(editor.id)) {
      if (!typed(editor)) drop()
      else {
        editor.detached = true
        editor.file = -1
        showDetached(editor)
        keepDraft(editor)
      }
    }
    refresh()
  }

  async function remove(ids: string[]): Promise<void> {
    try {
      const result = await api.notesDelete(root, ids, options.branch, options.head)
      if (!result.ok) return notify(result.reason ?? '')
      forget(ids)
    } catch (caught) {
      notify(errorMessage(caught))
    }
  }

  /** Shows the thread `id` as a change of it left it: changed, or gone with its last message. */
  async function change(id: string, request: Promise<NoteResult>): Promise<void> {
    try {
      const result = await request
      if (!result.ok) notify(result.reason)
      else if (result.note) put(result.note)
      else forget([id])
    } catch (caught) {
      notify(errorMessage(caught))
    }
  }

  /** The note the selection would make; null when it holds nothing of the side it started on. */
  function selected(): Anchor | null {
    if (options.historical || editorOnly()) return null
    const selection = getSelection()
    const side = container?.dataset.pick
    if (!container?.isConnected || !diff || !file || (side !== 'old' && side !== 'new') || !selection?.rangeCount || selection.isCollapsed) return null
    const range = selection.getRangeAt(0)
    const blob = blobOf(side)
    const rev = options.working ? options.head : side === 'new' ? file.to : file.from
    if (!container.contains(range.commonAncestorContainer) || !blob || !rev) return null
    const from = pointOf(container, range.startContainer, range.startOffset, side, true)
    const to = pointOf(container, range.endContainer, range.endOffset, side, false)
    // Both ends moved past each other onto the side's lines: none of them is selected.
    if (!from || !to || (from.line - to.line || from.col - to.col) > 0) return null
    const fit = anchor(sideLines(diff.hunks, side), from, to)
    if (!fit) return null
    const path = side === 'new' ? file.path : (file.oldPath ?? file.path)
    return { path, side, blob, rev, ...(side === 'old' ? { oldTarget: blobOf('new') ?? null } : {}), start: fit.start, end: fit.end, quote: fit.quote.slice(0, MAX_QUOTE) }
  }

  function add(): boolean {
    const at = selected()
    if (!at) return false
    addButton.remove()
    if (editor?.detached) {
      const e = editor
      if (e.sending.length || saving) return false
      const draft: Draft = { key: e.draft ?? newDraftKey(), branch: options.branch, anchor: at, text: e.area.value, start: '', images: e.images, version }
      if (!storeDraft(draft.key, draft)) { e.error.textContent = t('reviewDraftFull'); return false }
      editor = null
      openEditor(at, undefined, draft.text, draft.images, '', draft)
    } else openEditor(at)
    return true
  }

  /**
   * Opens the editor of a new note at `at`, of a reply to the thread `of.id`, or of its message `of.message` with its
   * `images`. A new note and a reply take images pasted or picked by path; an edit keeps the message's images as they are.
   */
  function openEditor(at: Anchor, of?: { id: string; message?: string }, text = '', images: NoteImage[] = [], start = text, draft?: Draft, detached = false): void {
    const open = editor
    if (open && (saving || open.sending.length || (draft && open.draft === draft.key) || (typed(open) && !keepDraft(open)))) {
      showEditor(open)
      return
    }
    options.draftHost.replaceChildren()
    const editing = of?.message !== undefined
    const area = h('textarea', {
      class: 'field d-note-input',
      rows: 3,
      maxLength: MAX_BODY,
      placeholder: t('notePlaceholder'),
      // The keys line under the field says what Enter and Esc do; one editor is open at a time, so the id is unique.
      'aria-describedby': 'd-note-keys',
      onkeydown: (event: KeyboardEvent) => {
        if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
        // The tab's own keys stay out of the editor.
        event.stopPropagation()
        if (event.key === 'Enter' && event.shiftKey) return
        event.preventDefault()
        if (event.key === 'Escape') closeEditor()
        else void save()
      },
      onpaste: editing ? undefined : (event: ClipboardEvent) => void paste(event)
    })
    area.value = text
    const error = h('div', { class: 'd-note-error' })
    const strip = h('div', { class: 'd-note-images' })
    const end = h('span', { class: 'd-note-end' })
    const mine: Editor = { anchor: at, original: draft?.anchor ?? at, branch: draft?.branch ?? (detached ? undefined : options.branch), detached, draft: draft?.key, id: of?.id, message: of?.message, start, images, sending: [], el: h('div', { class: 'd-note-edit' }, area, strip, error), area, error, end, file: file && !detached ? files.indexOf(file) : -1, version: draft ? draft.version : version }
    area.addEventListener('input', () => {
      if (keepDraft(mine) && held && !saving && !mine.sending.length) { held = false; options.closed() }
    })
    const attachButton = tool('imagePlus', 'imageAttach', () => {
      if (field.parentNode) return picker.input.focus()
      error.before(field)
      picker.start()
    })
    const picker = pathField({
      id: 'd-image-suggest',
      label: t('imagePath'),
      browse: (dir) => api.imagesBrowse(root, dir),
      take: (path) => void attach(path.slice(path.lastIndexOf('/') + 1), () => api.imagesAttach(root, path)).then((ok) => ok && closeField()),
      typed: () => (error.textContent = ''),
      cancel: () => closeField()
    })
    const field = h('div', { class: 'notes-skill-field d-note-attach' }, picker.input, picker.list, picker.done)
    // Under the field: Attach a file, what the keys do, and the thread's actions, which its card puts in `end`.
    mine.el.append(
      h(
        'div',
        { class: 'd-note-bar' },
        editing ? null : attachButton,
        h('span', { class: 'd-note-keys', id: 'd-note-keys' }, key('Enter', 'noteKeySave'), key('Shift+Enter', 'noteKeyLine'), key('Esc', 'noteKeyCancel'), editing ? null : key('Ctrl+V', 'noteKeyImage')),
        end
      )
    )
    // What the field said goes with it: it was about the path, which is gone.
    const closeField = () => {
      picker.stop()
      field.remove()
      error.textContent = ''
      area.focus()
    }
    /** The images, each with Remove unless the message is edited, then the ones being sent. */
    const draw = () => {
      strip.replaceChildren(
        ...mine.images.map((image) =>
          h(
            'span',
            { class: 'd-image-item' },
            thumbnail(root, image),
            editing
              ? null
              : h(
                  'button',
                  {
                    class: 'tool',
                    title: t('imageRemove', { name: image.name }),
                    'aria-label': t('imageRemove', { name: image.name }),
                    onclick: () => {
                      // The save running has taken the images already.
                      if (saving) return
                      mine.images = mine.images.filter((i) => i !== image)
                      draw()
                      area.focus()
                    }
                  },
                  icon('close')
                )
          )
        ),
        ...mine.sending.map((name) => h('span', { class: 'd-image' }, name))
      )
      keepDraft(mine)
    }
    /**
     * Attaches the image `get` stores while the message has room for one more; a refusal shows under the field. Nothing is
     * attached while the message is being saved: the save has taken its images already. True when attached.
     */
    const attach = async (name: string, get: () => Promise<{ ok: true; image: NoteImage } | { ok: false; reason: string }>): Promise<boolean> => {
      if (saving || editorOnly()) return false
      if (mine.images.length + mine.sending.length >= MAX_IMAGES) {
        error.textContent = t('imageMany')
        return false
      }
      error.textContent = ''
      mine.sending.push(name)
      draw()
      const result = await get().catch((caught: unknown) => ({ ok: false as const, reason: errorMessage(caught) }))
      if (editor !== mine) return false
      mine.sending.splice(mine.sending.indexOf(name), 1)
      if (!result.ok) error.textContent = result.reason
      else if (!mine.images.some((i) => i.id === result.image.id)) mine.images = [...mine.images, result.image]
      draw()
      if (held && !mine.sending.length && keepDraft(mine)) { held = false; options.closed() }
      return result.ok
    }
    /** Pasted image files are sent one after another, until one is refused; plain text pasted with them or alone goes in as text. */
    const paste = async (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files ?? [])
      const items = Array.from(event.clipboardData?.items ?? []).filter((item) => item.kind === 'file').map((item) => item.getAsFile())
      const pasted = (files.length ? files : items).filter((file): file is File => file?.type.startsWith('image/') === true)
      if (!pasted.length) return
      if (!event.clipboardData?.getData('text/plain')) event.preventDefault()
      for (const file of pasted) if (!(await attach(file.name, () => uploadImage(root, file, file.name)))) break
    }
    editor = mine
    if (detached) showDetached(mine)
    draw()
    options.rerender()
    area.focus()
  }

  function showDetached(e: Editor): void {
    options.draftHost.replaceChildren(h('div', { class: 'd-note' },
      h('div', { class: 'd-note-head' }, e.original.path, where(e.original)),
      h('div', { class: 'd-note-wait' }, t('reviewReanchor')), e.el))
  }

  /** Forgets the open editor: an opening of the tab may wait for it. */
  function drop(): void {
    if (editor?.draft && !storeDraft(editor.draft, null)) { editor.error.textContent = t('reviewDraftFull'); return }
    options.draftHost.replaceChildren()
    editor = null
    indexActiveDraft()
    options.closed()
  }

  function closeEditor(): void {
    if (saving) return
    drop()
    options.rerender()
  }

  /** Brings the open editor into view and focus; one in another file of the tab, that file first (with Whole file when its lines need it). */
  function showEditor(open: Editor): void {
    const focus = () => {
      if (!open.el.isConnected) return false
      open.el.scrollIntoView({ block: 'nearest' })
      open.area.focus({ preventScroll: true })
      return true
    }
    if (focus()) return
    if (open.file >= 0) options.show(open.file, false, () => void (focus() || options.show(open.file, true, focus)))
  }

  async function save(): Promise<void> {
    const open = editor
    // An image still being sent would be left out: the save waits for the user to press again.
    if (!open || saving || open.sending.length || editorOnly()) return
    if (open.detached) { open.error.textContent = t('reviewReanchor'); return }
    if (!open.area.value.trim()) {
      // Images alone make no message: say what is missing.
      if (open.images.length) open.error.textContent = t('noteNeedsText')
      return
    }
    // An edit that changes nothing sends nothing.
    if (open.message && open.area.value.trim() === open.start) return closeEditor()
    saving = true
    open.error.textContent = ''
    // Keep the upload references pinned until the worker has stored the note and its attachments.
    open.area.readOnly = true
    try {
      const body = open.area.value
      const images = open.images.length ? open.images : undefined
      const result = !open.id
        ? await api.noteAdd(root, { ...open.anchor, body, ...(images ? { images } : {}) }, options.branch, options.head, view)
        : open.message
          ? await api.noteEdit(root, open.id, open.message, body)
          : await api.noteReply(root, open.id, body, images)
      if (!result.ok) open.error.textContent = result.reason
      else if (result.note) {
        if (editor === open) drop()
        put(result.note)
      }
    } catch (caught) {
      open.error.textContent = errorMessage(caught)
    } finally {
      saving = false
      open.area.readOnly = false
    }
    // Not saved: the draft is kept again.
    if (editor === open && keepDraft(open) && held) { held = false; options.closed() }
  }

  /**
   * A message: an avatar and a head with its author and time, the verdict its thread's label does not say and Not sent next to
   * sent messages; one going on in the group of the one before (`prev`) has no head, its time shows in the gutter on hover or
   * focus. Edit while it is the user's own and unsent, and Delete, show on hover or focus too.
   */
  function message(n: ReviewNote, m: NoteMessage, prev: NoteMessage | undefined, marks: boolean): HTMLElement {
    const draft = unsentOf(n).includes(m)
    const cont = continues(prev, m)
    const when = fullDate(m.at / 1000)
    const author = m.author === 'user' ? [t('noteYou')] : [t('noteAgentPlain'), m.agent ? h('span', { class: 'd-note-kind' }, ` · ${m.agent}`) : null]
    return h(
      'div',
      { class: `d-note-msg ${m.author}${cont ? ' cont' : ''}${draft ? ' own-draft' : ''}`, dataset: { id: m.id } },
      h(
        'div',
        { class: 'd-note-gutter' },
        cont
          ? h('span', { class: 'd-note-clock', title: when }, hhmm(new Date(m.at)))
          : h('span', { class: `d-note-avatar ${m.author}` }, icon(m.author === 'user' ? 'user' : 'bot'))
      ),
      h(
        'div',
        { class: 'd-note-main' },
        cont
          ? null
          : h(
              'div',
              { class: 'd-note-msg-head' },
              h('span', { class: 'd-note-author' }, ...author),
              h('span', { class: 'muted', title: when }, relativeDate(m.at / 1000)),
              ...(showsVerdict(n, m) ? verdict(m) : []),
              draft && marks ? h('span', { class: 'muted d-note-unsent' }, `· ${t('noteUnsent')}`) : null
            ),
        h('div', { class: 'md' }, mdDom(m.body, openLink)),
        m.images?.length ? h('div', { class: 'd-note-images' }, ...m.images.map((image) => thumbnail(root, image))) : null
      ),
      h(
        'div',
        { class: 'd-note-tools' },
        draft ? tool('edit', 'noteEdit', () => openEditor(n, { id: n.id, message: m.id }, m.body, m.images)) : null,
        // The message lights up instead of the words on the button: they would cover its first line.
        dropTool('noteDeleteMessage', () => void change(n.id, api.noteRemove(root, n.id, m.id)), false)
      )
    )
  }

  /** After a redraw took the focused control away, focuses the control `selector` of the thread `id` in its place. */
  function refocus(id: string, selector: string): void {
    if (document.activeElement && document.activeElement !== document.body) return
    const found = container?.isConnected ? Array.from(container.querySelectorAll<HTMLElement>('.d-note')).find((el) => el.dataset.id === id) : undefined
    found?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
  }

  /**
   * A thread: where it is and its state, its messages, then Reply… and the thread's buttons in one row; the editor of a reply
   * takes that row and the buttons go under its field. A resolved thread is one line until it is opened, and its head closes it again.
   */
  function card(n: ReviewNote): HTMLElement {
    const resolved = n.resolvedAt !== undefined
    const mine = editor && !editor.detached && editor.id === n.id ? editor : null
    // The editor open in a thread keeps it open.
    const open = !resolved || unfolded.has(n.id) || mine !== null
    const fold = () => {
      // The editor open in the thread keeps it open: a press changes nothing.
      if (mine) return
      if (!unfolded.delete(n.id)) unfolded.add(n.id)
      options.rerender()
      refocus(n.id, '.d-note-fold')
    }
    const resolve = (yes: boolean) => {
      unfolded.delete(n.id)
      void change(n.id, api.noteResolve(root, n.id, yes)).then(() => refocus(n.id, '.d-note-toggle'))
    }
    const toggle = resolved ? action('undo', 'noteReopen', () => resolve(false)) : action('check', 'noteResolve', () => resolve(true))
    // Where the view placed it: on the old side its commit rewrote, or in code the branch has changed since. The tab notes.open
    // shows a note in is its original context, as before.
    const placed = options.historical ? [] : [
      n.changedHere ? label((options.view?.count ?? 0) > 1 ? 'noteChangedHereRun' : 'noteChangedHere') : null,
      n.outdated ? outdatedLabel(n, true) : null
    ]
    const at = { ...n, side: placedSide(n) }
    toggle.classList.add('d-note-toggle')
    const state = stateOf(n)
    // Sending again takes the sent mark off the messages nobody answered, so they go with the next sending.
    const resend = state === 'waiting' ? action('refresh', 'noteResend', () => void change(n.id, api.noteResend(root, n.id))) : null
    resend?.classList.add('d-note-resend')
    const actions = [resend, toggle, dropTool('noteDeleteThread', () => void remove([n.id]))]
    // The rail on the left repeats the colour of the verdict the label says.
    const verdictOf = state === 'answered' ? lastAnswer(n)?.verdict : undefined
    const props = { class: `d-note${resolved ? ' resolved' : ''}${verdictOf ? ` verdict-${verdictOf}` : ''}`, dataset: { id: n.id } }
    if (!open)
      return h(
        'div',
        props,
        h(
          'div',
          { class: 'd-note-head d-note-line' },
          h(
            'button',
            { class: 'd-note-fold', 'aria-expanded': 'false', onclick: fold },
            icon('chevronRight'),
            ...labels(n),
            ...placed,
            h('span', { class: 'd-note-first' }, firstLine(n.messages[0]?.body ?? '')),
            h('span', { class: 'muted' }, t('noteMessages', { count: n.messages.length }))
          ),
          ...actions
        )
      )
    const head = resolved
      ? h('button', { class: 'd-note-head d-note-fold', 'aria-expanded': 'true', onclick: fold }, icon('chevronDown'), where(at), ...labels(n), ...placed)
      : h('div', { class: 'd-note-head' }, where(at), ...labels(n), ...placed)
    const marks = marksUnsent(n)
    // A reply being written stays in its thread, resolved meanwhile or not; a new one starts only in a thread not resolved.
    const replying = mine && !mine.message ? mine : null
    replying?.end.replaceChildren(...actions.filter((el) => el !== null))
    return h(
      'div',
      props,
      head,
      h(
        'div',
        { class: 'd-note-body' },
        ...n.messages.map((m, i) =>
          mine?.message === m.id
            ? h('div', { class: 'd-note-msg editing' }, h('div', { class: 'd-note-gutter' }), mine.el)
            : // After the message being edited a group starts again: the editor took the place of its head.
              message(n, m, mine?.message === n.messages[i - 1]?.id ? undefined : n.messages[i - 1], marks)
        )
      ),
      replying
        ? h('div', { class: 'd-note-foot editing' }, replying.el)
        : h(
            'div',
            { class: 'd-note-foot' },
            resolved ? null : h('button', { class: 'd-note-reply', onclick: () => openEditor(n, { id: n.id }) }, icon('reply'), h('span', null, t('noteReply'))),
            ...actions
          )
    )
  }

  /** A row of the rows' grid with `child` in the code column of `side`. */
  function row(side: NoteSide, mode: DiffMode, child: HTMLElement): HTMLElement {
    const at = mode === 'unified' ? 2 : side === 'old' ? 1 : 3
    return h('div', { class: 'd-row d-notes' }, ...Array.from({ length: mode === 'unified' ? 3 : 4 }, (_, i) => h('div', null, i === at ? child : null)))
  }

  /**
   * The review skills: each path with Remove, and Add a skill, which opens a path field with suggestions.
   * Skills that could not be loaded show why, and nothing to change: a save would replace the stored list. A refused
   * change shows here, under the field or the list.
   */
  function skillsSection(loaded: { skills: string[] } | { error: string }): HTMLElement {
    const el = h('div', { class: 'notes-skills' })
    const head = (count: number | null) =>
      h('div', { class: 'notes-skills-head' }, h('span', { class: 'notes-skills-title' }, t('skillsTitle')), count === null ? null : h('span', { class: 'count' }, String(count)))
    if ('error' in loaded) {
      el.append(head(null), h('div', { class: 'd-note-error' }, t('notesLoadFailed', { error: loaded.error })))
      return el
    }
    let skills = loaded.skills
    let adding = false
    /** The save running: the next one waits for it and starts from the list it stored. */
    let saving: Promise<unknown> = Promise.resolve()
    const fieldError = h('div', { class: 'd-note-error', role: 'alert' })
    const listError = h('div', { class: 'd-note-error', role: 'alert' })
    const addSkill = h('button', { class: 'btn', onclick: openField }, t('skillAdd'))
    const picker = pathField({
      id: 'notes-skill-suggest',
      label: t('skillPath'),
      browse: (dir) => api.skillsBrowse(root, dir),
      take: (path) => void add(path),
      typed: () => refuse(null),
      cancel: () => {
        adding = false
        picker.stop()
        refuse(null)
        draw()
        addSkill.focus()
      }
    })
    const field = h('div', { class: 'notes-skill-field' }, picker.input, fieldError, picker.list, picker.done)

    function draw(): void {
      el.replaceChildren(
        head(skills.length),
        h('div', { class: 'notes-skills-hint' }, t('skillsHint')),
        ...skills.map((path, i) =>
          h(
            'div',
            { class: 'notes-skill' },
            h('span', { class: 'notes-skill-order' }, String(i + 1)),
            h('div', { class: 'notes-skill-text' }, h('b', null, skillName(path)), h('span', { class: 'mono' }, path)),
            h('button', { class: 'tool', title: t('skillRemove', { path }), 'aria-label': t('skillRemove', { path }), onclick: () => void remove(path) }, icon('close'))
          )
        ),
        listError,
        ...(adding ? [field] : skills.length < MAX_REVIEW_SKILLS ? [addSkill] : [])
      )
    }

    /** Shows why a change was refused at `at` (the field's line or the list's), and clears the other; null clears both. */
    function refuse(at: HTMLElement | null, reason = ''): void {
      for (const line of [fieldError, listError]) line.textContent = line === at ? reason : ''
    }

    function openField(): void {
      adding = true
      draw()
      picker.start()
    }

    /**
     * Stores the list `change` makes of the stored one, once the save before it has answered (the worker answers the list
     * it stored); true when stored. A refusal shows at `at`.
     */
    function save(change: (stored: string[]) => string[], at: HTMLElement): Promise<boolean> {
      const run = saving.then(async () => {
        try {
          const result = await api.skillsSet(root, change(skills))
          if (!result.ok) {
            refuse(at, result.reason)
            return false
          }
          skills = result.skills
          refuse(null)
          return true
        } catch (caught) {
          refuse(at, errorMessage(caught))
          return false
        }
      })
      saving = run
      return run
    }

    async function add(path: string): Promise<void> {
      if (!(await save((stored) => [...stored, path], fieldError))) return
      adding = false
      picker.stop()
      draw()
      // At ten skills there is no Add button: the focus stays in the list, on the last row.
      ;(skills.length < MAX_REVIEW_SKILLS ? addSkill : Array.from(el.querySelectorAll<HTMLElement>('.notes-skill .tool')).pop())?.focus()
    }

    async function remove(path: string): Promise<void> {
      if (!(await save((stored) => stored.filter((s) => s !== path), listError))) return
      draw()
      ;(adding ? picker.input : addSkill).focus()
    }

    draw()
    return el
  }

  async function openSkills(): Promise<void> {
    const loaded = await api.skills(root).catch((caught) => ({ error: errorMessage(caught) }))
    if (skillsButton.isConnected && !editorOnly()) showPopover(skillsButton, skillsSection(loaded))
  }

  async function openList(): Promise<void> {
    // The worker reads the agent's answers with the list: opening it shows the fresh ones.
    await load()
    if (!button.isConnected || editorOnly()) return
    const box = h('div', { class: 'notes-list' })
    /** The folded groups, kept over a redraw: those of another branch or commit are, until the user unfolds them. */
    const folded = new Set<string>(['reviewLegacy'])
    const group = (key: MessageKey, rows: HTMLElement[]) => rows.length ? [h('details', {
      open: !folded.has(key), ontoggle: (event: Event) => (event.currentTarget as HTMLDetailsElement).open ? folded.delete(key) : folded.add(key)
    }, h('summary', { class: 'notes-group' }, icon('chevronRight'), t(key), h('span', { class: 'count' }, String(rows.length))), ...rows)] : []
    const fill = () => {
      // The resolved threads last.
      const sorted = [...notes].sort((a, b) => Number(a.resolvedAt !== undefined) - Number(b.resolvedAt !== undefined) || a.path.localeCompare(b.path) || a.start.line - b.start.line)
      const said = notices()
      let confirming = false
      const clearAll = (event: MouseEvent) => {
        if (confirming) return void remove(sorted.map((n) => n.id))
        confirming = true
        ;(event.currentTarget as HTMLElement).textContent = t('notesClearConfirm')
      }
      const drafts = draftItems()
      box.replaceChildren(
        ...(said.length ? [h('div', { class: 'warning notes-notice' }, icon('warning'), h('div', null, ...said.map((text) => h('div', null, text))))] : []),
        ...(sorted.length
          ? [
              h(
                'div',
                { class: 'notes-head' },
                h('button', { class: 'tool', onclick: () => void copyText(notesText(sorted)) }, icon('copy'), t('notesCopyAll')),
                h('button', { class: 'tool', onclick: clearAll }, t('notesClearAll'))
              ),
              ...sorted.filter(n => !n.outdated).map(n => item(n)),
              ...group('reviewOutdated', sorted.filter(n => n.outdated).map(n => item(n)))
            ]
          : legacy.length || drafts.length ? [] : [h('div', { class: 'notes-empty muted' }, t('notesEmpty'))]),
        ...group('reviewLegacy', legacy.map(n => item(n))), ...group('reviewDrafts', drafts)
      )
    }
    fill()
    closeList = showPopover(button, box, () => {
      refill = null
      closeList = null
      // A refusal the list has shown is done with.
      refused = ''
      syncCount()
    })
    refill = fill
  }

  /** Whether the note `n` is of the file shown. */
  const ofFile = (n: ReviewNote) => n.reviewPath === file?.path

  /** The agent kinds Orca offers, plus claude and codex; the last one chosen first. */
  async function agents(): Promise<string[]> {
    let listed: string[] = []
    try {
      if (orca.host.has('agents.list')) {
        const answer = await orca.host.call('agents.list')
        listed = (Array.isArray(answer?.agents) ? answer.agents : []).map((a: { agent?: unknown }) => a?.agent).filter((a: unknown): a is string => typeof a === 'string' && a !== '')
      }
    } catch {
      listed = []
    }
    const all = [...new Set([...listed, 'claude', 'codex'])]
    return lastAgent && all.includes(lastAgent) ? [lastAgent, ...all.filter((a) => a !== lastAgent)] : all
  }

  let sending = false
  async function send(ids: string[], agent?: string, outdated?: boolean, target?: SessionTarget): Promise<void> {
    if (sending) return
    sending = true
    if (agent) {
      lastAgent = agent
      options.onAgent(agent)
    }
    let reason: string | null = null
    try {
      const result = await api.notesSend(root, ids, options.branch, options.head, agent, outdated, target, options.working)
      if (!result.ok) reason = result.reason
    } catch (caught) {
      reason = errorMessage(caught)
    } finally {
      sending = false
    }
    if (reason !== null && button.isConnected && !editorOnly()) showPopover(button, h('div', { class: 'd-note-error' }, reason))
  }

  /** The Orca CLI field under `anchor`: a path the worker checks and saves, then the send menu again, now with the chats. */
  function openCliField(anchor: HTMLButtonElement, requested?: ReviewNote): void {
    const error = h('div', { class: 'd-note-error', role: 'alert' })
    let close = () => {}
    const picker = pathField({
      id: 'notes-cli-suggest',
      label: t('cliPath'),
      browse: (dir) => api.cliBrowse(root, dir),
      take: (path) => void save(path),
      typed: () => (error.textContent = ''),
      cancel: () => close()
    })
    async function save(path: string): Promise<void> {
      const result = await api.cliSet(root, path).catch((caught) => ({ ok: false as const, reason: errorMessage(caught) }))
      if (!result.ok) {
        error.textContent = result.reason
        return
      }
      close()
      if (anchor.isConnected && !editorOnly()) void openSend(requested, anchor)
    }
    close = showPopover(anchor, h('div', { class: 'notes-skill-field notes-cli-field' }, h('div', { class: 'notes-skills-hint' }, t('cliHint')), picker.input, error, picker.list, picker.done), () => picker.stop())
    picker.start()
  }

  async function openSend(requested?: ReviewNote, trigger = sendButton): Promise<void> {
    const all = unsent(requested ? [requested] : notes.filter(sendable))
    if (!all.length) return
    // The earlier agent, when its terminal is open and it is free, takes the next messages: no kind to pick.
    const [same, session] = await Promise.all([
      api.notesAgent(root).then((r) => r.agent, () => null),
      api.notesSessionAgents(root).catch(() => ({ cli: true, agents: [] as SessionAgent[] }))
    ])
    const kinds = same ? [] : await agents()
    if (!trigger.isConnected || editorOnly()) return
    const here = all.filter(ofFile)
    // The agents running in the workspace now, main agents only; a terminal one takes the notes only when it is done.
    const mine = (list: ReviewNote[]): MenuEntry[] => [
      ...session.agents.map((a): MenuEntry => {
        const label = t(a.kind === 'chat' ? 'notesSessionChat' : 'notesSessionTerminal', { agent: a.agent, title: a.title })
        return { label: a.free ? label : t('notesSessionBusy', { label }), disabled: !a.free, run: () => void send(list.map((n) => n.id), undefined, !!requested, { kind: a.kind, id: a.id }) }
      }),
      ...(session.cli ? [] : [{ label: t('notesSetCli'), run: () => openCliField(trigger, requested) }])
    ]
    const group = (label: string, list: ReviewNote[]): MenuEntry[] => same
      ? [{ label: t('notesSendSame', { scope: label, agent: same }), run: () => void send(list.map((n) => n.id), undefined, !!requested) }, ...mine(list)]
      : [
          { label, disabled: true, run: () => undefined },
          ...mine(list),
          ...kinds.map((agent): MenuEntry => ({ label: t('notesNewAgent', { agent }), run: () => void send(list.map((n) => n.id), agent, !!requested) }))
        ]
    const rect = trigger.getBoundingClientRect()
    showMenu(rect.left, rect.bottom + 4, [
      ...group(t('notesSendAll', { count: all.length }), all),
      ...(here.length && here.length < all.length ? ['separator' as const, ...group(t('notesSendFile', { count: here.length }), here)] : [])
    ], trigger)
  }

  function shownIn(n: ReviewNote): number {
    if (options.historical) return n.id === options.source ? noteFileIndex(files, n, file ? files.indexOf(file) : -1) : -1
    // A view places outdated notes too; the whole branch places none.
    return n.reviewPath ? files.findIndex(f => f.path === n.reviewPath) : -1
  }

  function item(n: ReviewNote): HTMLElement {
    // A note carried to the file shown is there, at its lines in this version.
    const index = shownIn(n)
    // A live thread the view does not show opens in the whole branch, where it can be answered.
    const elsewhere = options.view !== undefined && !n.outdated && !n.reviewPath
    // A thread the code does not show is read here, whole.
    const whole = n.outdated || legacy.includes(n)
    const at = `${n.path}:${lineSpan(n)}`
    const name = n.path.lastIndexOf('/') + 1
    return h(
      'div',
      { class: `notes-item${n.resolvedAt !== undefined ? ' resolved' : ''}` },
      h(
        'div',
        { class: 'notes-body' },
        h(
          'button',
          { class: 'notes-open', onclick: () => (index >= 0 ? reveal(index, n.id) : void openCommit(n.id, elsewhere)) },
          h(
            'span',
            { class: 'notes-where' },
            h('span', { class: 'path', title: at }, h('span', { class: 'dir' }, at.slice(0, name)), at.slice(name)),
            label(placedSide(n) === 'old' ? 'noteSideOld' : 'noteSideNew'),
            ...labels(n),
            n.outdated ? outdatedLabel(n, true) : null,
            elsewhere ? h('span', { class: 'd-label', title: t('noteNotInViewTip') }, t('noteNotInView')) : null,
            whole ? null : h('span', { class: 'muted' }, t('noteMessages', { count: n.messages.length }))
          ),
          h('span', { class: 'notes-quote' }, whole ? n.quote : firstLine(n.quote)),
          whole ? null : h('span', null, firstLine(n.messages[0]?.body ?? ''))
        ),
        ...(whole ? [
          h('div', { class: 'notes-thread' }, ...n.messages.map(m => h('div', { class: `notes-msg ${m.author}` },
            h('div', { class: 'notes-who' }, icon(m.author === 'agent' ? 'bot' : 'user'), h('b', null, authorOf(m)), ...verdict(m)), h('div', { class: 'md' }, mdDom(m.body, openLink)), ...(m.images ?? []).map(i => thumbnail(root, i))))),
          legacy.includes(n)
            ? h('button', { class: 'btn', onclick: () => void change(n.id, api.noteInclude(root, n.id, options.branch, options.head)) }, t('reviewInclude'))
            : stateOf(n) === 'unsent' ? h('button', { class: 'btn', onclick: (event: MouseEvent) => void openSend(n, event.currentTarget as HTMLButtonElement) }, t('reviewSendOne')) : null
        ] : [])
      ),
      dropTool('noteDeleteThread', () => void remove([n.id]), false)
    )
  }

  /**
   * A note this tab does not show: the worker opens, in this tab, the commit whose own diff shows it, or with `whole` the whole
   * branch, which the panel then shows too; a refusal shows at the top of the list.
   */
  async function openCommit(id: string, whole = false): Promise<void> {
    closeList?.()
    try {
      const result = await (whole ? api.reviewWhole(root, id) : api.notesOpen(root, id))
      if (!result.ok) notify(result.reason ?? '')
    } catch (caught) {
      notify(errorMessage(caught))
    }
  }

  /** Shows the file of a note and scrolls to its card; the whole file when the note is of the diff shown but its lines are not in the changed regions. */
  function reveal(index: number, id: string): void {
    closeList?.()
    const scroll = () => {
      const found = container?.isConnected ? Array.from(container.querySelectorAll<HTMLElement>('.d-note')).find((el) => el.dataset.id === id) : undefined
      found?.scrollIntoView({ block: 'center' })
      return found !== undefined
    }
    options.show(index, false, () => {
      if (!scroll()) options.show(index, true, scroll)
    })
  }

  const onUp = () => {
    if (!pressed) return
    pressed = false
    const range = selected() && getSelection()?.getRangeAt(0)
    if (!range) return
    const rects = range.getClientRects()
    const end = rects[rects.length - 1] ?? range.getBoundingClientRect()
    // In first, so its width is known: the label makes it wider than its height.
    document.body.append(addButton)
    addButton.style.left = `${Math.max(4, Math.min(end.right + 4, innerWidth - addButton.offsetWidth - 4))}px`
    addButton.style.top = `${Math.max(4, Math.min(end.top + end.height / 2 - 13, innerHeight - 30))}px`
  }
  // While the press is held the selection collapses first and then grows: only a collapse after it ends the pick.
  const onSelection = () => {
    if (pressed || getSelection()?.isCollapsed === false) return
    if (container) delete container.dataset.pick
    addButton.remove()
  }
  const onScroll = () => addButton.remove()
  document.addEventListener('mouseup', onUp)
  document.addEventListener('selectionchange', onSelection)
  document.addEventListener('scroll', onScroll, true)

  return {
    buttons: [button, skillsButton, sendButton],
    openList,
    rowsAfter(side, line, mode) {
      if (editorOnly()) return []
      const rows = shown.filter((n) => placedSide(n) === side && n.end.line === line).map((n) => row(side, mode, card(n)))
      const open = editor
      // A new note's editor stands in a card of its own, headed with where it will be.
      if (open && !open.detached && !open.id && files[open.file] === file && open.anchor.side === side && open.anchor.end.line === line && open.anchor.blob === blobOf(side))
        rows.push(row(side, mode, h('div', { class: 'd-note d-note-new' }, h('div', { class: 'd-note-head' }, where(open.anchor)), h('div', { class: 'd-note-foot editing' }, open.el))))
      return rows
    },
    mark(html, side, line, length) {
      // The text a new note's open editor is about stays marked, as a note's is.
      const draft = editor && !editor.detached && !editor.id && files[editor.file] === file && editor.anchor.blob === blobOf(side) ? [editor.anchor] : []
      for (const n of [...shown, ...draft]) {
        const range = coveredRange({ ...n, side: placedSide(n) }, side, line, length)
        if (range) html = markRange(html, range[0], range[1], 'note-mark', true)
      }
      return html
    },
    attach(lines, next, nextFile, mode) {
      container = lines
      diff = next
      file = nextFile
      shown = options.historical
        ? [...notes, ...legacy].filter(n => n.id === options.source && n.blob === noteBlob(nextFile, n.side))
        : notes.filter(n => n.reviewPath === nextFile.path)
      // The side a selection starts on: CSS keeps the other side and the cards out of it.
      lines.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return
        pressed = true
        addButton.remove()
        const cell = (event.target as Element).closest<HTMLElement>('.d-code')
        const kind = cell?.classList.contains('del') ? '-' : cell?.classList.contains('add') ? '+' : ' '
        if (cell) lines.dataset.pick = pickSide(mode, cell.parentElement?.children[1] === cell ? 'left' : 'right', kind)
        else delete lines.dataset.pick
      })
    },
    load,
    reveal: revealNote,
    addFromSelection: add,
    restore() {
      if (applied) restoreDraft()
      else restoring = true
    },
    hold(reason, leavingReview = false) {
      const open = editor
      if (!leavingReview && editorOnly()) {
        options.draftHost.classList.remove('editor-only')
        options.draftHost.replaceChildren()
        if (open?.detached) showDetached(open)
        options.rerender()
      }
      if (!open) return false
      if (!saving && !open.sending.length && keepDraft(open)) { held = false; return false }
      held = true
      if (leavingReview && !editorOnly()) {
        closePopups()
        addButton.remove()
        options.draftHost.classList.add('editor-only')
        options.draftHost.replaceChildren(h('div', { class: 'd-note' },
          h('div', { class: 'd-note-head' }, open.original.path, where(open.original)),
          open.el, h('button', { class: 'btn', onclick: closeEditor }, t('reviewDraftDelete'))))
      }
      open.el.querySelector('.d-note-wait')?.remove()
      open.el.append(h('div', { class: 'd-note-wait', role: 'status' }, leavingReview ? t('reviewDraftHeld') : reason))
      showEditor(open)
      return true
    },
    visible: () => shown,
    writing: () => editor !== null,
    dispose() {
      loads++
      closePopups()
      document.removeEventListener('mouseup', onUp)
      document.removeEventListener('selectionchange', onSelection)
      document.removeEventListener('scroll', onScroll, true)
      addButton.remove()
      closeList?.()
      disposeImages()
    }
  }
}
