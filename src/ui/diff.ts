import type { DiffLine, FileDiff, NoteSide, SelectionFile, ViewRange } from '../shared/protocol.ts'
import { api, errorMessage } from './api.ts'
import { dialog } from './dialogs.ts'
import { h, icon } from './dom.ts'
import { segments, wordChanges, type ChangeKind, type LineMarks, type Segment } from './diffmodel.ts'
import { fileIcon } from './fileicons.ts'
import { shortHash, statusName } from './format.ts'
import { mountHalves, type Part, type PartSide } from './halves.ts'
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
  /** Long lines wrap; without it the halves scroll sideways together, as in WebStorm. */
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

/**
 * HTML per line, highlighted when the language is known: between two folds the old side (unchanged and deleted lines) and the new
 * one (unchanged and added) are each highlighted as one text, so a comment or a string over many lines keeps its color.
 */
function highlight(list: Segment[], language: string | null): Map<DiffLine, string> {
  const html = new Map<DiffLine, string>()
  let texts: Record<NoteSide, DiffLine[]> = { old: [], new: [] }
  const flush = () => {
    for (const side of ['new', 'old'] as const) {
      const lines = texts[side]
      const result = highlightLines(lines.map((line) => line.text), language)
      // The old pass only fills the lines the new pass does not have.
      lines.forEach((line, i) => (side === 'new' || line.kind === '-') && html.set(line, result[i]))
    }
    texts = { old: [], new: [] }
  }
  for (const segment of list) {
    if (segment.kind === 'fold') flush()
    else for (const side of ['old', 'new'] as const) texts[side].push(...(segment.kind === 'same' ? segment.lines : segment[side]))
  }
  flush()
  return html
}

/** What a stretch is drawn from beside its lines: their colored text, the words that changed, the notes. */
interface Ink { html: Map<DiffLine, string>; marks: Map<DiffLine, LineMarks>; notes: NotesView | null }

/** A line of code; `sides` are its numbers on the sides the half shows, which notes and selections go by. */
function code(line: DiffLine, sides: NoteSide[], { html, marks, notes }: Ink): HTMLElement {
  const changed = marks.get(line)
  let marked = html.get(line) ?? ''
  for (const [from, to] of changed?.ranges ?? []) marked = markRange(marked, from, to, 'word')
  for (const side of sides) {
    const n = line[side]
    if (n !== undefined && notes) marked = notes.mark(marked, side, n, line.text.length)
  }
  const el = h('div', { class: `d-code${changed?.toEnd ? ' to-end' : ''}` })
  for (const side of sides) if (line[side] !== undefined) el.dataset[side] = String(line[side])
  el.innerHTML = `<span class="cx">${marked || '\u200b'}</span>`
  return el
}

/** Lines in one color, and their numbers for the column beside: one text when each line is one row high, a row per line when they wrap. */
function runOf(lines: DiffLine[], tone: string, sides: NoteSide[], wrap: boolean, ink: Ink): [HTMLElement, HTMLElement] {
  const number = (line: DiffLine, side: NoteSide) => String(line[side] ?? '')
  const numbers = wrap
    ? lines.map((line) => h('div', null, ...sides.map((side) => h('span', null, number(line, side)))))
    : sides.map((side) => h('span', null, lines.map((line) => number(line, side)).join('\n')))
  return [h('div', { class: `d-run ${tone}` }, ...lines.map((line) => code(line, sides, ink))), h('div', { class: `d-num ${tone}` }, ...numbers)]
}

const cardsPart = (cards: HTMLElement[]): PartSide => ({ el: h('div', { class: 'd-cards' }, ...cards.map((card) => h('div', { class: 'd-card' }, card))), nums: [] })

/**
 * A block's lines in one half, the cards of the notes on a line right under it. Those under the last line are handed back: they
 * stand after the block, and its color ends with its lines. `runs`: the lines, each run in its tone.
 */
function blockSide(runs: [lines: DiffLine[], tone: string][], kind: ChangeKind, sides: NoteSide[], wrap: boolean, ink: Ink): { side: PartSide; after: HTMLElement[] } {
  const el = h('div', { class: 'd-block' })
  const nums: PartSide['nums'] = []
  let after: HTMLElement[] = []
  const put = (lines: DiffLine[], tone: string) => {
    if (after.length) el.append(cardsPart(after).el)
    const pair = runOf(lines, tone, sides, wrap, ink)
    el.append(pair[0])
    nums.push(pair)
    after = []
  }
  for (const [lines, tone] of runs) {
    let from = 0
    lines.forEach((line, i) => {
      const cards = sides.flatMap((side) => (line[side] === undefined ? [] : (ink.notes?.cardsAfter(side, line[side]) ?? [])))
      if (!cards.length) return
      put(lines.slice(from, i + 1), tone)
      after = cards
      from = i + 1
    })
    if (from < lines.length) put(lines.slice(from), tone)
  }
  // No line of the block here: a thin line where the other half has them.
  if (!nums.length) {
    el.classList.add('none', kind)
    nums.push([el, h('div', { class: `d-num none ${kind}` })])
  }
  return { side: { el, nums }, after }
}

/** Unchanged lines folded away, as WebStorm draws them: a wave, with the declaration it hides; a click or Enter shows them. */
function foldSide(from: number, tip: string, name: string | undefined, reachable: boolean): PartSide {
  const wave = () => {
    const el = h('span', { class: 'd-wave' })
    el.innerHTML = '<svg aria-hidden="true"><rect width="100%" height="8" fill="url(#d-wave)"/></svg>'
    return el
  }
  const el = h('div', { class: 'd-fold', title: tip, dataset: { from: String(from) }, ...(reachable ? { role: 'button', tabindex: '0', 'aria-label': tip } : { 'aria-hidden': 'true' }) }, wave(), name ? h('span', { class: 'd-fold-name' }, name) : null)
  return { el, nums: [[el, h('div', { class: 'd-num d-fold', title: tip, dataset: { from: String(from) } }, wave())]] }
}

const lineSpan = (first: number, last: number) => (first === last ? `${first}` : `${first}–${last}`)
const blockTitle = { added: 'overviewAdded', deleted: 'overviewDeleted', modified: 'overviewModified' } as const

/** The halves' stretches from those of the file: `split` draws both sides, `unified` one column of both, `old` or `new` that side alone. */
function renderParts(list: Segment[], path: string, layout: DiffMode | NoteSide, wrap: boolean, notes: NotesView | null): { parts: Part[]; blocks: { part: number; kind: ChangeKind; title: string }[] } {
  const marks = new Map<DiffLine, LineMarks>()
  const worded = new Set<Segment>()
  for (const block of list) {
    if (block.kind !== 'modified') continue
    const words = wordChanges(block.old.map((line) => line.text), block.new.map((line) => line.text))
    if (!words) continue
    worded.add(block)
    for (const side of ['old', 'new'] as const) block[side].forEach((line, i) => marks.set(line, words[side][i]))
  }
  const ink: Ink = { html: highlight(list, languageFor(path)), marks, notes }
  const parts: Part[] = []
  const blocks: { part: number; kind: ChangeKind; title: string }[] = []
  const split = layout === 'split'
  const sides: NoteSide[] = layout === 'unified' ? ['old', 'new'] : split ? ['new'] : [layout]
  const cards = (old: HTMLElement[], next: HTMLElement[]) => {
    if (split && (old.length || next.length)) parts.push({ kind: 'cards', old: cardsPart(old), new: cardsPart(next) })
    else if (next.length) parts.push({ kind: 'cards', new: cardsPart(next) })
  }
  for (const segment of list) {
    if (segment.kind === 'fold') {
      const { from, count, name } = segment
      const tip = count === undefined ? t('diffShowRest') : t('diffShowLines', { count })
      parts.push({ kind: 'fold', ...(split ? { old: foldSide(from, tip, name, false) } : {}), new: foldSide(from, tip, name, true) })
    } else if (segment.kind === 'same') {
      // Cut at the lines with cards: a card takes room in its half only, and the lines after it are level again.
      let from = 0
      const put = (to: number) => {
        const lines = segment.lines.slice(from, to)
        from = to
        if (!lines.length) return
        const half = (on: NoteSide[]): PartSide => {
          const pair = runOf(lines, 'same', on, wrap, ink)
          return { el: pair[0], nums: [pair] }
        }
        parts.push({ kind: 'same', ...(split ? { old: half(['old']) } : {}), new: half(sides) })
      }
      segment.lines.forEach((line, i) => {
        const old = split || sides.includes('old') ? (notes?.cardsAfter('old', line.old!) ?? []) : []
        const next = split || sides.includes('new') ? (notes?.cardsAfter('new', line.new!) ?? []) : []
        if (!old.length && !next.length) return
        put(i + 1)
        if (split) cards(old, next)
        else cards([], [...old, ...next])
      })
      put(segment.lines.length)
    } else {
      const { kind } = segment
      const words = worded.has(segment) ? ' words' : ''
      const tone = (side: NoteSide) => (split && kind === 'modified' ? `mod-${side}${words}` : `${side === 'old' ? 'del' : 'add'}${words}`)
      const runs = (on: NoteSide[]) => on.map((side): [DiffLine[], string] => [segment[side], tone(side)])
      const old = split ? blockSide(runs(['old']), kind, ['old'], wrap, ink) : null
      const next = blockSide(runs(sides), kind, sides, wrap, ink)
      // A deletion has old numbers only; the rest go by the new side.
      const numbers = kind === 'deleted' ? segment.old.map((line) => line.old!) : segment.new.map((line) => line.new!)
      blocks.push({ part: parts.length, kind, title: t(blockTitle[kind], { lines: lineSpan(numbers[0], numbers[numbers.length - 1]) }) })
      parts.push({ kind, ...(old ? { old: old.side } : {}), new: next.side })
      cards(old?.after ?? [], next.after)
    }
  }
  return { parts, blocks }
}

/** Fills the container with the hint shown while no file is open. */
export function showDiffPlaceholder(container: HTMLElement): void {
  container.replaceChildren(h('div', { class: 'diff-view' }, h('div', { class: 'diff-note muted' }, t('diffSelectFile'))))
}

/** The side an added or a deleted file has, in one half of its own; null for a file with both. */
const onlySide = (file: SelectionFile): NoteSide | null => (/^[A?]/.test(file.status) ? 'new' : file.status.startsWith('D') ? 'old' : null)

/** Shows `files[index]` in the container and loads the notes; Alt+↑/↓ moves between files, F7 between changes, Ctrl+Shift+A notes the selection. */
export function mountDiff(container: HTMLElement, options: DiffOptions): { notes: NotesView | null; place(): { path?: string; top: number }; reload(): Promise<void>; keepPlace(change: () => void): void; dispose(): void } {
  const { root, files, onPrefs, onIndex, onNoteAgent } = options
  let index = Math.max(0, Math.min(options.index, files.length - 1))
  let mode = options.mode
  let wholeFile = options.wholeFile
  let wrap = Boolean(options.wrap)
  let diff: FileDiff | null = null
  /** The diff read holds the whole file: for Whole file, or since a fold was opened. */
  let whole = false
  /** The folds opened, by their first hidden line. */
  const opened = new Set<number>()
  /** The blocks of changes among the stretches shown: what F7 goes through. */
  const blocks = new Set<number>()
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
  /** What the folds are drawn with; heavier under the pointer, as in WebStorm. */
  const waves = h('div', { class: 'd-defs', 'aria-hidden': 'true' })
  const wave = (id: string, width: number) => `<pattern id="${id}" width="16" height="8" patternUnits="userSpaceOnUse"><path d="M0 4c2.7-4 5.3-4 8 0s5.3 4 8 0" fill="none" stroke="currentColor" stroke-width="${width}"/></pattern>`
  waves.innerHTML = `<svg width="0" height="0">${wave('d-wave', 1)}${wave('d-wave-on', 2)}</svg>`
  /** Over the code when git's answer was cut short. */
  const truncated = h('div', { class: 'diff-note muted', hidden: true }, t('diffTruncated'))
  const body = h('div', { class: 'diff-body', tabindex: '-1' })
  // Next to the body, not in it: render() replaces what the body holds.
  const overview = mountOverview(() => halves.total())
  const halves = mountHalves(body, () => overview.draw())
  const draftHost = h('div', { class: 'd-draft-host' })
  const notes = (options.review || options.working) && options.branch && options.head ? mountNotes({
    branch: options.branch, head: options.head, view: options.view, working: options.working, historical: options.historical, source: options.source, draftHost,
    root,
    files,
    agent: options.noteAgent,
    onAgent: onNoteAgent,
    closed: () => options.onEditorClosed(),
    rerender: redraw,
    reveal: (el, block) => {
      // The editor of a detached draft stands over the code, not in a half.
      if (!halves.reveal(el, block)) el.scrollIntoView({ block })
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
    truncated,
    waves,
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
      h('div', { class: 'diff-rev', title: hash === WORKTREE ? '' : hash ?? '' }, hash === WORKTREE ? null : icon('lock'), h('span', { class: 'hash' }, hash === WORKTREE ? t('changesWorking') : shortHash(hash ?? '')), h('bdi', { class: 'path', dir: 'ltr' }, where))
    // An added file has no old version, a deleted one no new version: one half, one label.
    const only = onlySide(file)
    revs.replaceChildren(...(only === 'new' ? [] : [rev(file.from, file.oldPath ?? file.path)]), ...(only === 'old' ? [] : [rev(file.to, file.path)]))
    counter.textContent = t('diffFileCounter', { index: index + 1, count: files.length })
    prevFile.disabled = index === 0
    nextFile.disabled = index === files.length - 1
  }

  /** Puts a message where the code was. */
  function say(text: string, tone = 'muted'): void {
    halves.clear()
    blocks.clear()
    truncated.hidden = true
    body.replaceChildren(h('div', { class: `diff-note ${tone}` }, text))
    overview.set([])
  }

  function render(): void {
    if (!diff) return
    const file = files[index]
    const last = Math.max(0, ...diff.hunks.flatMap(({ lines }) => [lines.findLast((line) => line.old)?.old ?? 0, lines.findLast((line) => line.new)?.new ?? 0]))
    // A file changed since the list was read may have both sides after all: neither is left out then.
    const only = onlySide(file)
    const layout = only && diff.hunks.every(({ lines }) => lines.every((line) => line.kind === (only === 'new' ? '+' : '-'))) ? only : mode
    const lines = h('div', { class: `diff-lines ${layout}${wrap ? ' wrap' : ''}`, style: `--num-w: ${String(last).length + 2}ch` })
    // Also for a file without rows: the notes go by the file shown (the This file group of the send menu).
    notes?.attach(lines, diff, file)
    count.textContent = ''
    if (diff.binary) return say(t('diffBinary'))
    if (!diff.hunks.length) return say(file.oldPath ? t('diffRenamedOnly') : t('diffNoChanges'))
    const rendered = renderParts(segments(diff.hunks, { whole, opened, ...(wholeFile ? { context: Infinity } : {}) }), diff.path, layout, wrap, notes)
    blocks.clear()
    for (const { part } of rendered.blocks) blocks.add(part)
    count.textContent = t('diffChangesCount', { count: blocks.size })
    truncated.hidden = !diff.truncated
    halves.show(lines, rendered.parts)
    overview.set(wholeFile ? [...rendered.blocks.map(({ part, kind, title }): OverviewMark => ({ span: () => halves.partSpan(part), go: () => halves.toPart(part), kind, title })), ...noteMarks(lines)] : [])
  }

  /** Draws the file again where it is scrolled to. */
  function redraw(): void {
    const top = body.scrollTop
    render()
    halves.scrollTo(top)
  }

  /** Shows the lines of the fold that starts at `from`; they are read with the whole file, once. */
  async function unfold(from: number): Promise<void> {
    if (!whole) {
      const mine = token
      let next: FileDiff
      try {
        next = await api.rangeDiff(root, files[index], true)
      } catch (error) {
        return void dialog({ title: t('diffShowRest'), body: [errorMessage(error)], buttons: [{ label: t('ok'), value: true }] })
      }
      if (mine !== token) return
      // Cut short, it may lack changes the diff shown has: the fold stays, and the note over the code says why.
      if (next.truncated) {
        truncated.hidden = false
        return
      }
      diff = next
      whole = true
    }
    opened.add(from)
    redraw()
    // The fold had the keyboard.
    body.focus({ preventScroll: true })
  }

  /** The marks of the notes shown, from the row of their first line to the row of their last; a note without its rows here has none. */
  function noteMarks(lines: HTMLElement): OverviewMark[] {
    const row = (side: NoteSide, line: number) => lines.querySelector<HTMLElement>(`.d-code[data-${side}="${line}"]`)
    return (notes?.visible() ?? []).flatMap((n): OverviewMark[] => {
      const from = row(placedSide(n), n.start.line)
      const to = row(placedSide(n), n.end.line)
      const text = (n.messages[0]?.body ?? '').split('\n', 1)[0]
      return from && to ? [{ span: () => halves.span(from, to), go: () => void halves.reveal(from, 'center'), kind: n.resolvedAt === undefined ? 'note' : 'note-resolved', title: t('overviewNote', { lines: lineSpan(n.start.line, n.end.line), text }) }] : []
    })
  }

  /** Shows the current file's header over the loading note; a load still running for another file is dropped. */
  function clear(): number {
    syncHeader()
    diff = null
    count.textContent = ''
    halves.reset()
    opened.clear()
    say(t('diffLoading'))
    return ++token
  }

  /** Loads and shows the current file; true when it is shown, not overtaken by another load or failed. */
  async function load(): Promise<boolean> {
    if (!files[index]) {
      syncHeader()
      say(options.reason ?? t('diffSelectFile'))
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
      whole = wholeFile
      failed = false
      render()
      const [first] = blocks
      if (top !== undefined) halves.scrollTo(top)
      else if (wholeFile && first !== undefined) halves.toPart(first)
      else halves.scrollTo(0)
      return true
    } catch (error) {
      if (mine === token) say(errorMessage(error), 'error')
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
    redraw()
  }

  /** Scrolls the next or previous block of changes to a third of the view down, where the halves are level. */
  function jump(direction: 1 | -1): void {
    const next = halves.next(direction, (part) => blocks.has(part))
    if (next !== null) halves.toPart(next)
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
  const foldAt = (event: Event) => (event.target as Element).closest?.<HTMLElement>('.d-fold')?.dataset.from
  body.addEventListener('click', (event) => {
    const from = foldAt(event)
    if (from) void unfold(Number(from))
  })
  body.addEventListener('keydown', (event) => {
    const from = event.key === 'Enter' || event.key === ' ' ? foldAt(event) : undefined
    if (!from) return
    event.preventDefault()
    void unfold(Number(from))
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
        const next = await api.rangeDiff(root, file, whole)
        if (mine !== token || (!failed && JSON.stringify(next) === JSON.stringify(diff))) return
        failed = false
        diff = next
        redraw()
      } catch (error) {
        if (mine !== token) return
        failed = true
        say(errorMessage(error), 'error')
      }
    },
    /** Runs `change`, a new size of the code, with the line at the top of the view kept in its place. */
    keepPlace: halves.keep,
    dispose() {
      token++
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('keyup', settle)
      removeEventListener('blur', settle)
      notes?.dispose()
      halves.dispose()
    }
  }
}
