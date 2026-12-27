import type { DiffHunk, DiffLine, FileDiff, NoteSide, SelectionFile, ViewRange } from '../shared/protocol.ts'
import { api, errorMessage } from './api.ts'
import { dialog } from './dialogs.ts'
import { h, icon } from './dom.ts'
import { changeBlocks, changedRange, hiddenBefore, splitRows, type ChangeKind } from './diffmodel.ts'
import { fileIcon } from './fileicons.ts'
import { shortHash, statusName } from './format.ts'
import { WORKTREE } from '../shared/changes.ts'
import { t } from '../shared/i18n.ts'
import { highlightLines, languageFor, loadLanguage, markRange } from './highlight.ts'
import { findKey, withKey } from './keys.ts'
import { placedSide } from './notemodel.ts'
import { mountNotes, type NotesView } from './notes.ts'
import { mountOverview, type OverviewMark } from './overview.ts'

export type DiffMode = 'split' | 'unified'

export interface DiffOptions {
  review?: boolean
  /** The files are the uncommitted ones, against the working copy. */
  working?: boolean
  branch?: string
  head?: string
  /** The review view the files are of, with its commit count; absent for the whole branch. */
  view?: ViewRange & { count: number }
  historical?: boolean
  source?: string
  list?: boolean
  reason?: string
  root: string
  files: SelectionFile[]
  index: number
  mode: DiffMode
  wholeFile: boolean
  /** Long lines wrap; without it each half scrolls sideways on its own, as in WebStorm. */
  wrap: boolean
  /** Called when the user switches layout, context or wrapping, to remember it. */
  onPrefs(mode: DiffMode, wholeFile: boolean, wrap: boolean): void
  /** The agent the notes were last sent to, and the call that remembers a new choice. */
  noteAgent?: string
  onNoteAgent(agent: string): void
  /** Called when the user moves to another file with the arrows. */
  onIndex(index: number): void
  /** Called when the note editor closes: saved, cancelled, or its thread gone. */
  onEditorClosed(): void
  /** The id of a note to scroll to once, when the notes and the file are loaded; without one, a note being written in a frame before this one opens again. */
  reveal?: string
  /** Where the first file shown is scrolled to instead of its top: Orca made the tab anew, and this is where the frame before left it. */
  scroll?: number
  /** Called as the file shown scrolls, with its index and whether it shows the whole file. */
  onScroll(top: number, index: number, wholeFile: boolean): void
}

/** Highlight ranges for lines paired with a counterpart: only the changed middle is emphasised. */
function wordRanges(hunks: DiffHunk[]): Map<DiffLine, [number, number]> {
  const ranges = new Map<DiffLine, [number, number]>()
  for (const hunk of hunks) {
    for (const { left, right } of splitRows(hunk)) {
      if (left?.kind !== '-' || right?.kind !== '+' || left.text.length > 2000 || right.text.length > 2000) continue
      const range = changedRange(left.text, right.text)
      if (!range) continue
      ranges.set(left, [range[0], range[1]])
      ranges.set(right, [range[0], range[2]])
    }
  }
  return ranges
}

/** HTML per line, highlighted when the language is known: each hunk's old side (context and `-`) and new side (context and `+`) are highlighted on their own. */
function highlightHunks(hunks: DiffHunk[], language: string | null): Map<DiffLine, string> {
  const html = new Map<DiffLine, string>()
  for (const hunk of hunks) {
    for (const [side, skip] of [['new', '-'], ['old', '+']] as const) {
      const lines = hunk.lines.filter((line) => line.kind !== skip)
      const result = highlightLines(lines.map((line) => line.text), language)
      // The old pass only fills the lines the new pass does not have.
      lines.forEach((line, i) => (side === 'new' || line.kind === '-') && html.set(line, result[i]))
    }
  }
  return html
}

/** A cell of code; `sides` are the line's numbers on the sides the cell shows, which notes and selections go by. */
function code(line: DiffLine | undefined, sides: Partial<Record<NoteSide, number>>, ranges: Map<DiffLine, [number, number]>, html: Map<DiffLine, string>, notes: NotesView | null): HTMLElement {
  if (!line) return h('div', { class: 'd-code d-empty' })
  const range = ranges.get(line)
  let marked = html.get(line) ?? ''
  if (range && range[0] !== range[1]) marked = markRange(marked, range[0], range[1], 'word')
  for (const side of ['old', 'new'] as const) {
    const n = sides[side]
    if (n !== undefined && notes) marked = notes.mark(marked, side, n, line.text.length)
  }
  const el = h('div', { class: `d-code ${line.kind === '+' ? 'add' : line.kind === '-' ? 'del' : ''}`, 'data-old': sides.old, 'data-new': sides.new })
  // The text in a box of its own: unwrapped, the box shifts sideways with its half's scroll bar while the number stays.
  el.innerHTML = `<span class="cx">${marked || '\u200b'}</span>`
  return el
}

const num = (value: number | undefined, kind?: string) =>
  h('div', { class: `d-num ${kind === '+' ? 'add' : kind === '-' ? 'del' : ''}` }, value === undefined ? '' : String(value))

/** Where git left unchanged lines out, as WebStorm shows it: a click (or Enter) shows the whole file. */
const foldRow = (count: number) =>
  h('div', { class: 'd-fold', role: 'button', tabindex: '0', title: t('diffWholeFileTip') }, icon('unfold'), h('span', null, t('diffUnchangedLines', { count })))

const lineSpan = (first: number, last: number) => (first === last ? `${first}` : `${first}–${last}`)
const blockTitle = { added: 'overviewAdded', deleted: 'overviewDeleted', modified: 'overviewModified' } as const

/** The single place that turns hunks into rows; the rows of notes follow the lines they end on. */
function renderLines(diff: FileDiff, mode: DiffMode, notes: NotesView | null): { rows: HTMLElement[]; blocks: { first: HTMLElement; last: HTMLElement; kind: ChangeKind; title: string }[]; columns: Record<NoteSide, number> } {
  const ranges = wordRanges(diff.hunks)
  // The widest line of each half in columns, tabs to the next stop of 4, for its scroll bar; unified has one half, `new`.
  const columns = { old: 0, new: 0 }
  const widen = (side: NoteSide, line: DiffLine | undefined) => {
    if (!line) return
    let width = 0
    for (const ch of line.text) width = ch === '\t' ? width + 4 - (width % 4) : width + 1
    columns[side] = Math.max(columns[side], width)
  }
  const html = highlightHunks(diff.hunks, languageFor(diff.path))
  const rows: HTMLElement[] = []
  // What each row changes, and its line numbers for the title of its block.
  const changed: { add: boolean; del: boolean; old?: number; new?: number }[] = []
  // A note row belongs to the block of the line above it, so F7 does not stop at it.
  const after = (side: NoteSide, line: number | undefined) => {
    if (line === undefined) return
    for (const row of notes?.rowsAfter(side, line, mode) ?? []) {
      rows.push(row)
      const { add, del } = changed[changed.length - 1]
      changed.push({ add, del })
    }
  }
  const hidden = hiddenBefore(diff.hunks)
  for (const [i, hunk] of diff.hunks.entries()) {
    if (hidden[i] > 0) {
      rows.push(foldRow(hidden[i]))
      changed.push({ add: false, del: false })
    }
    if (mode === 'split') {
      for (const { left, right } of splitRows(hunk)) {
        const isChange = left?.kind !== ' ' || right?.kind !== ' '
        rows.push(
          h(
            'div',
            { class: `d-row${isChange ? ' change' : ''}` },
            num(left?.old, left?.kind),
            code(left, { old: left?.old }, ranges, html, notes),
            num(right?.new, right?.kind),
            code(right, { new: right?.new }, ranges, html, notes)
          )
        )
        changed.push({ add: right?.kind === '+', del: left?.kind === '-', old: left?.old, new: right?.new })
        widen('old', left)
        widen('new', right)
        after('old', left?.old)
        after('new', right?.new)
      }
    } else {
      for (const line of hunk.lines) {
        rows.push(h('div', { class: `d-row${line.kind === ' ' ? '' : ' change'}` }, num(line.old, line.kind), num(line.new, line.kind), code(line, { old: line.old, new: line.new }, ranges, html, notes)))
        changed.push({ add: line.kind === '+', del: line.kind === '-', old: line.old, new: line.new })
        widen('new', line)
        after('old', line.old)
        after('new', line.new)
      }
    }
  }
  const blocks = changeBlocks(changed).map(({ start, end, kind }) => {
    // A deletion has old numbers only; the rest go by the new side.
    const side = kind === 'deleted' ? 'old' : 'new'
    const numbers = changed.slice(start, end + 1).flatMap((row) => row[side] ?? [])
    return { first: rows[start], last: rows[end], kind, title: t(blockTitle[kind], { lines: lineSpan(numbers[0], numbers[numbers.length - 1]) }) }
  })
  return { rows, blocks, columns }
}

/** Fills the container with the hint shown while no file is open. */
export function showDiffPlaceholder(container: HTMLElement): void {
  container.replaceChildren(h('div', { class: 'diff-view' }, h('div', { class: 'diff-note muted' }, t('diffSelectFile'))))
}

/** Shows `files[index]` in the container and loads the notes; Alt+↑/↓ moves between files, F7 between changes, Ctrl+Shift+A notes the selection. */
export function mountDiff(container: HTMLElement, options: DiffOptions): { notes: NotesView | null; place(): { path?: string; top: number }; reload(): Promise<void>; keepPlace(change: () => void): void; dispose(): void } {
  const { root, files, onPrefs, onIndex, onNoteAgent } = options
  let index = Math.max(0, Math.min(options.index, files.length - 1))
  let mode = options.mode
  let wholeFile = options.wholeFile
  let wrap = Boolean(options.wrap)
  /** How far each half is scrolled sideways: kept across a redraw (a note opened or saved), reset for another load. */
  const sx: Record<NoteSide, number> = { old: 0, new: 0 }
  /** Watches the type of the code (a font arriving, Orca's editor font or the palette changing) to size the scroll bars again. */
  let resize: ResizeObserver | null = null
  /** The half a press in the code started in, for scrolling it while a selection is dragged past its edge. */
  let dragSide: NoteSide | null = null
  /** The halves' sideways shift as rules of their own: changing one restyles that half's text only. */
  const shift = h('style')
  const applyShift = () => {
    const at = (cells: string, side: NoteSide) => `${cells} { transform: translateX(${-sx[side]}px) }`
    shift.textContent = [
      at('.diff-lines.split:not(.wrap) .d-row > .d-code:nth-child(2) > .cx', 'old'),
      at('.diff-lines.split:not(.wrap) .d-row > .d-code:nth-child(4) > .cx, .diff-lines.unified:not(.wrap) .d-row > .d-code > .cx', 'new')
    ].join('\n')
  }
  let diff: FileDiff | null = null
  let changes: HTMLElement[] = []
  let token = 0
  /** The code gave way to why it could not be read again: the next answer is drawn even when it is the same. */
  let failed = false
  /** A held key moved past files without loading them: the one shown loads when it comes up. */
  let behind = false
  /** Taken by the first load: a later one opens at the top. */
  let restore = options.scroll

  const title = h('div', { class: 'diff-title' })
  const counter = h('span', { class: 'files-count' })
  /** The revisions the two halves show, over them, as in WebStorm. */
  const revs = h('div', { class: 'diff-revs' })
  /** How many blocks of changes the file shown has: what F7 goes through. */
  const count = h('span', { class: 'diff-count' })
  /** Unwrapped, a scroll bar per half under the code, kept at the bottom of the view. */
  const bars = h('div', { class: 'diff-hbars' })
  const body = h('div', { class: 'diff-body', tabindex: '-1' })
  // Next to the body, not in it: render() replaces what the body holds.
  const overview = mountOverview(body)
  const draftHost = h('div', { class: 'd-draft-host' })
  const notes = (options.review || options.working) && options.branch && options.head ? mountNotes({
    branch: options.branch, head: options.head, view: options.view, working: options.working, historical: options.historical, source: options.source, draftHost,
    root,
    files,
    agent: options.noteAgent,
    onAgent: onNoteAgent,
    closed: () => options.onEditorClosed(),
    rerender: () => {
      const top = body.scrollTop
      render()
      body.scrollTop = top
    },
    show: (next, whole, then) => {
      const ready = next === index && (wholeFile || !whole) && diff !== null
      if (next !== index) {
        index = next
        onIndex(index)
      }
      if (whole && !wholeFile) {
        wholeFile = true
        onPrefs(mode, wholeFile, wrap)
      }
      if (ready) then()
      else
        void load().then((shown) => {
          if (shown) then()
        })
    }
  }) : null
  // Icons, as WebStorm's diff draws them; the name and the key are in the tip and for screen readers.
  const tool = (name: Parameters<typeof icon>[0], tip: string, run: () => void) => h('button', { class: 'tool icon-only', title: tip, 'aria-label': tip, onclick: run }, icon(name))
  const prevFile = tool('left', t('diffPrevFile'), () => go(index - 1))
  const nextFile = tool('right', t('diffNextFile'), () => go(index + 1))
  const splitButton = tool('split', withKey(t('diffSplitTip'), 'layout'), () => setMode('split'))
  const unifiedButton = tool('unified', withKey(t('diffUnifiedTip'), 'layout'), () => setMode('unified'))
  const wrapButton = tool('wrap', t('diffWrapTip'), () => setWrap(!wrap))
  const wholeButton = tool('unfold', withKey(t('diffWholeFileTip'), 'wholeFile'), () => setWhole(!wholeFile))
  const openButton = tool('goToFile', t('diffGoToFile'), () => void openWorkingFile())
  // The view the files are of, as the panel's Files header names it: one commit with its subject, or the oldest…newest of a run.
  const range = options.view
  const caption = !range ? null
    : range.count > 1 ? t('reviewViewRun', { first: shortHash(range.hashes.at(-1) ?? range.from), last: shortHash(range.to), commits: t('commitsCount', { count: range.count }) })
    : range.subject ? t('reviewViewCommit', { hash: shortHash(range.to), subject: range.subject }) : shortHash(range.to)
  const view = h(
    'div',
    { class: 'diff-view' },
    h(
      'div',
      { class: 'diff-header' },
      tool('up', t('diffPrevChangeTip'), () => jump(-1)),
      tool('down', t('diffNextChangeTip'), () => jump(1)),
      h('span', { class: 'sep' }),
      prevFile,
      counter,
      nextFile,
      h('span', { class: 'sep' }),
      title,
      h('div', { class: 'spacer' }),
      count,
      // Three groups: how the halves stand, how much of the file shows, and the way out to the file itself.
      h('div', { class: 'seg' }, splitButton, unifiedButton),
      h('span', { class: 'sep' }),
      wrapButton,
      wholeButton,
      h('span', { class: 'sep' }),
      openButton,
      // The review's own group, last: what the view shows first, then what to do with the notes.
      ...(notes ? [h('span', { class: 'sep' }), ...notes.buttons] : [])
    ),
    revs,
    shift,
    draftHost,
    h('div', { class: 'diff-main' }, body, overview.el)
  )

  async function openWorkingFile(): Promise<void> {
    const file = files[index]
    if (!file) return
    try {
      const result = await api.openWorkingFile(root, file.path)
      if (!result.ok) throw new Error(result.reason)
    } catch (error) {
      await dialog({ title: t('diffGoToFile'), body: [errorMessage(error)], buttons: [{ label: t('ok'), value: true }] })
    }
  }

  function syncHeader(): void {
    for (const [button, on] of [[splitButton, mode === 'split'], [unifiedButton, mode === 'unified'], [wrapButton, wrap], [wholeButton, wholeFile]] as const) {
      button.classList.toggle('on', on)
      button.setAttribute('aria-pressed', String(on))
    }
    const file = files[index]
    openButton.disabled = !file
    if (!file) return
    const letter = file.status[0] ?? 'M'
    const path = file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path
    const slash = file.path.lastIndexOf('/') + 1
    title.replaceChildren(
      h('span', { class: `status-letter st-${letter}`, title: statusName(letter) ?? file.status }, letter),
      fileIcon(file.path),
      // The folder muted and the name in bold; a rename shows where the file was.
      h('span', { class: 'path', title: path }, h('bdi', { dir: 'ltr' }, h('span', { class: 'dir' }, path.slice(0, path.length - file.path.length + slash)), h('b', null, file.path.slice(slash)))),
      ...(caption ? [h('span', { class: 'diff-caption muted', title: caption }, caption)] : [])
    )
    const rev = (hash: string | null, where: string) =>
      h('div', { class: 'diff-rev', title: hash === WORKTREE ? '' : hash ?? '' }, hash === WORKTREE ? null : icon('lock'), h('span', { class: 'hash' }, hash === WORKTREE ? t('changesWorking') : hash ? shortHash(hash) : t('diffFromEmpty')), h('bdi', { class: 'path', dir: 'ltr' }, where))
    // An added file has no old version, a deleted one no new version: that half says so.
    revs.replaceChildren(rev(letter === 'A' ? null : file.from, file.oldPath ?? file.path), rev(letter === 'D' ? null : file.to, file.path))
    counter.textContent = t('diffFileCounter', { index: index + 1, count: files.length })
    prevFile.disabled = index === 0
    nextFile.disabled = index === files.length - 1
  }

  function render(): void {
    if (!diff) return
    const digits = String(Math.max(0, ...diff.hunks.map((x) => Math.max(x.oldStart, x.newStart) + x.lines.length))).length
    const lines = h('div', { class: `diff-lines ${mode}${wrap ? ' wrap' : ''}`, style: `--num-w: ${digits + 2}ch` })
    // Also for a file without rows: the notes go by the file shown (the This file group of the send menu).
    notes?.attach(lines, diff, files[index], mode)
    const note = (text: string) => h('div', { class: 'diff-note muted' }, text)
    count.textContent = ''
    if (diff.binary) {
      body.replaceChildren(note(t('diffBinary')))
      changes = []
      overview.set([])
      return
    }
    if (!diff.hunks.length) {
      body.replaceChildren(note(files[index].oldPath ? t('diffRenamedOnly') : t('diffNoChanges')))
      changes = []
      overview.set([])
      return
    }
    const rendered = renderLines(diff, mode, notes)
    changes = rendered.blocks.map((block) => block.first)
    lines.append(...rendered.rows)
    body.replaceChildren(...(diff.truncated ? [note(t('diffTruncated'))] : []), lines, ...(wrap ? [] : [bars]))
    count.textContent = t('diffChangesCount', { count: changes.length })
    if (!wrap) sizeBars(lines, rendered.columns)
    overview.set(wholeFile ? [...rendered.blocks.map(({ first, last, kind, title }) => ({ from: first, to: last, kind, title })), ...noteMarks(lines)] : [])
  }

  /**
   * A scroll bar under each half of `lines` that shifts that half's text sideways; the line numbers stay. Each is as wide as
   * the half's widest line (`columns` times the width of a character of the code's font) and the cell's padding, so it scrolls
   * exactly as far as the text overflows. shortcut: a wide character (CJK, emoji) counts as one column; measure such lines
   * when they show up in diffs.
   */
  function sizeBars(lines: HTMLElement, columns: Record<NoteSide, number>): void {
    const probe = h('span', { class: 'cx-probe', 'aria-hidden': 'true' }, '0'.repeat(100))
    lines.append(probe)
    const fills: [NoteSide, HTMLElement, HTMLElement][] = []
    const bar = (side: NoteSide) => {
      const fill = h('div', { class: 'hbar-fill' })
      const el = h('div', { class: 'hbar', dataset: { side } }, fill)
      el.addEventListener('scroll', () => {
        sx[side] = el.scrollLeft
        applyShift()
      }, { passive: true })
      fills.push([side, el, fill])
      return el
    }
    bars.className = `diff-hbars ${mode}`
    bars.style.setProperty('--num-w', lines.style.getPropertyValue('--num-w'))
    bars.replaceChildren(...(mode === 'split' ? [h('span'), bar('old'), h('span'), bar('new')] : [h('span'), h('span'), bar('new')]))
    const measure = () => {
      const advance = probe.getBoundingClientRect().width / 100
      for (const [side, el, fill] of fills) {
        fill.style.width = `${Math.ceil(columns[side] * advance) + 20}px`
        el.scrollLeft = sx[side]
        sx[side] = el.scrollLeft
      }
      applyShift()
    }
    resize?.disconnect()
    // The probe takes the code's font: it changes size when the font arrives or Orca's editor font or the palette changes.
    resize = new ResizeObserver(measure)
    resize.observe(probe)
    measure()
  }

  /** The marks of the notes shown, from the row of their first line to the row of their last; a note without its rows here has none. */
  function noteMarks(lines: HTMLElement): OverviewMark[] {
    const row = (side: NoteSide, line: number) => lines.querySelector(`.d-code[data-${side}="${line}"]`)?.closest<HTMLElement>('.d-row')
    return (notes?.visible() ?? []).flatMap((n): OverviewMark[] => {
      const from = row(placedSide(n), n.start.line)
      const to = row(placedSide(n), n.end.line)
      const text = (n.messages[0]?.body ?? '').split('\n', 1)[0]
      return from && to ? [{ from, to, kind: n.resolvedAt === undefined ? 'note' : 'note-resolved', title: t('overviewNote', { lines: lineSpan(n.start.line, n.end.line), text }) }] : []
    })
  }

  /** Shows the current file's header over the loading note; a load still running for another file is dropped. */
  function clear(): number {
    syncHeader()
    diff = null
    count.textContent = ''
    sx.old = sx.new = 0
    applyShift()
    body.replaceChildren(h('div', { class: 'diff-note muted' }, t('diffLoading')))
    overview.set([])
    return ++token
  }

  /** Loads and shows the current file; true when it is shown, not overtaken by another load or failed. */
  async function load(): Promise<boolean> {
    if (!files[index]) {
      syncHeader()
      body.replaceChildren(h('div', { class: 'diff-note muted' }, options.reason ?? t('diffSelectFile')))
      prevFile.disabled = nextFile.disabled = true
      return true
    }
    const mine = clear()
    const top = restore
    restore = undefined
    try {
      // The grammar loads with the diff: render() highlights with it, or shows the text plain when it failed.
      const [result] = await Promise.all([api.rangeDiff(root, files[index], wholeFile), loadLanguage(languageFor(files[index].path))])
      if (mine !== token) return false
      diff = result
      failed = false
      render()
      if (top !== undefined) body.scrollTop = top
      else {
        body.scrollTop = 0
        if (wholeFile && changes.length) jump(1, -Infinity)
      }
      return true
    } catch (error) {
      if (mine === token) body.replaceChildren(h('div', { class: 'diff-note error' }, errorMessage(error)))
      return false
    }
  }

  /**
   * Shows the file at `next`. A held key (`held`, the key's repeat) only moves the header: the file it stops on loads when the
   * key comes up, not each one it passes; Orca refuses a plugin more than 120 requests in 10 s, the sidebar's included.
   */
  function go(next: number, held = false): void {
    if (next < 0 || next >= files.length || next === index) return
    index = next
    if (held) {
      clear()
      behind = true
      return
    }
    onIndex(index)
    void load()
  }

  /** The key held over files came up, or the frame lost the keyboard before it did. */
  function settle(): void {
    if (!behind || draftHost.classList.contains('editor-only')) return
    behind = false
    onIndex(index)
    void load()
  }

  function setMode(next: DiffMode): void {
    if (next === mode) return
    mode = next
    onPrefs(mode, wholeFile, wrap)
    syncHeader()
    render()
  }

  function setWhole(next: boolean): void {
    wholeFile = next
    onPrefs(mode, wholeFile, wrap)
    void load()
  }

  function setWrap(next: boolean): void {
    wrap = next
    onPrefs(mode, wholeFile, wrap)
    syncHeader()
    const top = body.scrollTop
    render()
    body.scrollTop = top
  }

  /** Scrolls the next or previous block of changes to just below the top of the view. */
  function jump(direction: 1 | -1, from = body.getBoundingClientRect().top + 40): void {
    if (!changes.length) return
    const top = body.getBoundingClientRect().top + 40
    const offsets = changes.map((el) => el.getBoundingClientRect().top - from)
    let i = direction > 0 ? offsets.findIndex((y) => y > 2) : offsets.findLastIndex((y) => y < -2)
    if (i < 0) i = direction > 0 ? 0 : changes.length - 1
    body.scrollTop += changes[i].getBoundingClientRect().top - top
  }

  function onKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null
    // A menu or popover (.layer), a dialog (.overlay) or the busy spinner owns the keys, as in the panel.
    if (draftHost.classList.contains('editor-only') || document.querySelector('.busy, .overlay, .layer')) return
    // Leave typing and open dialogs or menus alone; the file tree and commit list still get the shortcuts.
    if (event.defaultPrevented || target?.closest?.('input, textarea, select, [contenteditable], .overlay, .menu') || target?.isContentEditable) return
    const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    if ((event.altKey && event.key === 'ArrowUp') || (plain && event.key === 'ArrowLeft')) go(index - 1, event.repeat)
    else if ((event.altKey && event.key === 'ArrowDown') || (plain && event.key === 'ArrowRight')) go(index + 1, event.repeat)
    else if (event.key === 'F7') jump(event.shiftKey ? -1 : 1)
    else if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === 'KeyA') {
      if (!notes?.addFromSelection()) return
    } else {
      const key = findKey(event, ['diff'])?.id
      if (key === 'layout') setMode(mode === 'split' ? 'unified' : 'split')
      else if (key === 'wholeFile') setWhole(!wholeFile)
      else return
    }
    event.preventDefault()
  }

  document.addEventListener('keydown', onKey)
  document.addEventListener('keyup', settle)
  addEventListener('blur', settle)
  container.replaceChildren(view)
  body.addEventListener('scroll', () => diff && options.onScroll(body.scrollTop, index, wholeFile), { passive: true })
  // A fold row stands for the lines git left out: it shows the whole file.
  body.addEventListener('click', (event) => (event.target as Element).closest?.('.d-fold') && setWhole(true))
  body.addEventListener('keydown', (event) => {
    if ((event.key !== 'Enter' && event.key !== ' ') || !(event.target as Element).closest?.('.d-fold')) return
    event.preventDefault()
    setWhole(true)
  })
  /** The half of the code a pointer event is over; null over a scroll bar or a note's card, which scroll on their own. */
  const sideAt = (target: EventTarget | null): NoteSide | null => {
    const cell = (target as Element | null)?.closest?.('.d-row:not(.d-notes) > *')
    if (!cell?.parentElement) return null
    return mode === 'split' && Array.prototype.indexOf.call(cell.parentElement.children, cell) < 2 ? 'old' : 'new'
  }
  const barOf = (side: NoteSide | null) => (side ? bars.querySelector<HTMLElement>(`.hbar[data-side="${side}"]`) : null)
  /** Scrolls a half sideways; kept at once, as a redraw may come before the bar's scroll event. */
  const scrollHalf = (side: NoteSide, bar: HTMLElement, dx: number) => {
    bar.scrollLeft += dx
    sx[side] = bar.scrollLeft
  }
  // Unwrapped: a sideways gesture, or Shift with the wheel, over a half scrolls that half; the vertical wheel stays the view's.
  body.addEventListener('wheel', (event) => {
    if (wrap || !diff) return
    const dx = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.shiftKey ? event.deltaY : 0
    const side = dx ? sideAt(event.target) : null
    const bar = barOf(side)
    if (!side || !bar || bar.scrollWidth <= bar.clientWidth) return
    scrollHalf(side, bar, dx)
    event.preventDefault()
  }, { passive: false })
  // A selection dragged past the edge of its half scrolls it, as an editor does.
  // shortcut: it scrolls while the pointer moves out there, not while it is held still; add a timer if that is missed.
  body.addEventListener('mousedown', (event) => (dragSide = wrap ? null : sideAt(event.target)))
  body.addEventListener('mousemove', (event) => {
    const bar = event.buttons === 1 ? barOf(dragSide) : null
    if (!dragSide || !bar) return
    const { left, right } = bar.getBoundingClientRect()
    if (event.clientX > right - 8) scrollHalf(dragSide, bar, 16)
    else if (event.clientX < left + 8) scrollHalf(dragSide, bar, -16)
  })
  const shown = load()
  if (options.list) void notes?.openList()
  else void notes?.load()
  // Once the file is shown, reveal finds it loaded and does not load it again; the notes view waits for its list itself.
  const id = options.reveal
  void shown.then((ok) => {
    if (!ok) return
    if (id) notes?.reveal(id)
    else if (!options.list && !options.historical) notes?.restore()
  })
  return {
    notes,
    /** The file shown and how far it is scrolled, for a view that takes over from this one. */
    place: () => ({ path: files[index]?.path, top: body.scrollTop }),
    /** Reads the file shown again, for a working copy that may have changed; the same diff is left as it is, with its selection. */
    async reload() {
      const file = files[index]
      if (!file || !diff) return
      const mine = ++token
      // The threads are placed on the file as it is now, also where the diff itself is the same.
      void notes?.load()
      try {
        const next = await api.rangeDiff(root, file, wholeFile)
        if (mine !== token || (!failed && JSON.stringify(next) === JSON.stringify(diff))) return
        failed = false
        const top = body.scrollTop
        diff = next
        render()
        body.scrollTop = top
      } catch (error) {
        if (mine !== token) return
        failed = true
        body.replaceChildren(h('div', { class: 'diff-note error' }, errorMessage(error)))
      }
    },
    /** Runs `change`, a new size of the code, with the row at the top of the view kept in its place. */
    keepPlace(change: () => void) {
      const { left, top } = body.getBoundingClientRect()
      const row = document.elementFromPoint(left + 1, top + 1)?.closest('.diff-lines > *')
      const before = row?.getBoundingClientRect().top ?? 0
      change()
      if (row) body.scrollTop += row.getBoundingClientRect().top - before
    },
    dispose() {
      token++
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('keyup', settle)
      removeEventListener('blur', settle)
      notes?.dispose()
      overview.dispose()
      resize?.disconnect()
    }
  }
}
