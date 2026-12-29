import type { DiffHunk, DiffLine } from '../shared/protocol.ts'
import { CONTEXT_LINES } from '../shared/diffwire.ts'

export type ChangeKind = 'added' | 'deleted' | 'modified'

/** A stretch of the file: lines both sides have, a block of changed ones (what F7 goes to), or unchanged lines folded away. */
export type Segment =
  | { kind: 'same'; lines: DiffLine[] }
  | { kind: ChangeKind; old: DiffLine[]; new: DiffLine[] }
  /** `from`: the first hidden line of the new side, the fold's name in `opened`; no `count`: to the end of the file, however far. */
  | { kind: 'fold'; from: number; count?: number; name?: string }

/** What git takes for the line that opens a declaration, for a language it has no rules for. */
const DECLARATION = /^[A-Za-z_$]/

/** The name in a line that opens a declaration, or the line itself without its opening bracket. */
export function declaredName(text: string): string {
  const named = /(?:^|\s)(?:function\*?|class|interface|enum|type|const|let|var|def|func|fn|struct|trait|impl|namespace|module)\s+(?:\([^)]*\)\s*)?([\w$]+)/.exec(text)
  return named?.[1] ?? text.replace(/\s*\{\s*$/, '').trim()
}

/** Unchanged lines between two changes: those known after the one, how many git left out, those known before the other. */
interface Run { before: DiffLine[]; gap: number; after: DiffLine[]; section: string }

/**
 * The hunks as stretches from the top of the file to its end, unchanged lines farther than `context` from a change folded.
 * `whole`: the hunks hold every line; without it git sent one line more than `context`, so a file that goes on is told from one
 * that ends. `opened`: the folds to show, by their `from`; one whose lines are not known stays closed.
 */
export function segments(hunks: DiffHunk[], { context = CONTEXT_LINES, whole = false, opened = new Set<number>() }: { context?: number; whole?: boolean; opened?: ReadonlySet<number> } = {}): Segment[] {
  const out: Segment[] = []
  /** The last declaration in the lines so far, to tell a fold that hides one from a fold below it. */
  let declared = ''
  const note = (lines: DiffLine[]) => (declared = lines.findLast((line) => DECLARATION.test(line.text))?.text ?? declared)
  const same = (lines: DiffLine[]) => {
    if (!lines.length) return
    out.push({ kind: 'same', lines })
    note(lines)
  }

  function unchanged({ before, gap, after, section }: Run, last: boolean): void {
    const first = !out.length
    const known = [...before, ...after]
    const top = first ? 0 : context
    const bottom = last ? 0 : context
    const hidden = known.length + gap - top - bottom
    // The end of the file is not known: git sent a line more than is shown.
    const goesOn = last && !whole && hidden > 0
    const from = before.length ? before[0].new! + top : 1
    if (!goesOn && gap === 0 && (hidden <= 1 || opened.has(from))) return same(known)
    same(gap ? before.slice(0, top) : known.slice(0, top))
    const shown = bottom ? (gap ? after : known).slice(-bottom) : []
    out.push({ kind: 'fold', from, ...(goesOn ? {} : { count: Math.max(gap, hidden) }), ...nameOf(shown, gap ? after.slice(0, -bottom) : known.slice(top, known.length - bottom), gap ? section : '') })
    same(shown)
  }

  /** The declaration the lines under a fold are inside of, when the fold hides it. */
  function nameOf(shown: DiffLine[], hidden: DiffLine[], section: string): { name?: string } {
    const under = shown.find((line) => line.text.trim())
    if (!under || DECLARATION.test(under.text)) return {}
    // Git cuts the line it names a hunk by; the one that shows above the fold is that line when it starts the same.
    const opens = hidden.findLast((line) => DECLARATION.test(line.text))?.text ?? (section && !declared.startsWith(section) ? section : '')
    return opens ? { name: declaredName(opens) } : {}
  }

  let run: Run = { before: [], gap: 0, after: [], section: '' }
  let next = 1
  for (const hunk of hunks) {
    // An added file has no old side: its new side counts.
    const side = hunk.oldStart > 0 ? 'old' : 'new'
    const start = side === 'old' ? hunk.oldStart : hunk.newStart
    run.gap += Math.max(0, start - next)
    run.section = hunk.section
    next = start
    for (let i = 0; i < hunk.lines.length; ) {
      if (hunk.lines[i].kind === ' ') {
        ;(run.gap || !out.length ? run.after : run.before).push(hunk.lines[i++])
        next++
        continue
      }
      const block: { old: DiffLine[]; new: DiffLine[] } = { old: [], new: [] }
      for (; i < hunk.lines.length && hunk.lines[i].kind !== ' '; i++) block[hunk.lines[i].kind === '-' ? 'old' : 'new'].push(hunk.lines[i])
      next += block[side].length
      if (run.gap || run.before.length || run.after.length) unchanged(run, false)
      run = { before: [], gap: 0, after: [], section: '' }
      out.push({ kind: !block.old.length ? 'added' : !block.new.length ? 'deleted' : 'modified', ...block })
      note(block.new)
    }
  }
  if (run.before.length) unchanged(run, true)
  return out
}

/** The marked parts of a line as `[start, end)`; `toEnd`: the last one runs on over the line break. */
export interface LineMarks { ranges: [number, number][]; toEnd: boolean }

/** Over this many pairs of words the comparison is left out, and the block is colored whole. */
const MAX_PAIRS = 1_000_000
const WORD = /[\p{L}\p{N}_$]+/gu
const isWord = (ch: string) => /[\p{L}\p{N}_$]/u.test(ch)

/** The words of a text; `first`: the word starts its line. */
const wordsOf = (text: string) =>
  Array.from(text.matchAll(WORD), (m) => ({ text: m[0], start: m.index, end: m.index + m[0].length, first: !text.slice(text.lastIndexOf('\n', m.index) + 1, m.index).trim() }))

/**
 * What changed inside a block, compared by words over all its lines, as WebStorm does: the words both sides have in the same
 * order stay plain, and punctuation and spaces next to them too where they are equal. Of several ways to pair the words, one
 * where a word starts its line on both sides wins, then the lowest. Null when the sides share no word or are too long.
 */
export function wordChanges(old: string[], next: string[]): { old: LineMarks[]; new: LineMarks[] } | null {
  if (!old.length || !next.length) return null
  const [a, b] = [old, next].map((lines) => lines.map((line) => line + '\n').join(''))
  const [x, y] = [wordsOf(a), wordsOf(b)]
  if (x.length * y.length > MAX_PAIRS) return null
  const width = y.length + 1
  const best = new Uint32Array((x.length + 1) * width)
  // A pair counts far more than its place: the place only settles a tie.
  const worth = (i: number, j: number) => 4096 + (x[i].first && y[j].first ? 1 : 0)
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      const skip = Math.max(best[(i - 1) * width + j], best[i * width + j - 1])
      best[i * width + j] = x[i - 1].text === y[j - 1].text ? Math.max(skip, best[(i - 1) * width + j - 1] + worth(i - 1, j - 1)) : skip
    }
  }
  if (!best[best.length - 1]) return null
  const marks: { old: [number, number][]; new: [number, number][] } = { old: [], new: [] }
  /** The texts between two pairs, less what is equal at their ends. */
  const between = (a0: number, a1: number, b0: number, b1: number) => {
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0] && !isWord(a[a0])) a0++, b0++
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1] && !isWord(a[a1 - 1])) a1--, b1--
    if (a0 < a1) marks.old.unshift([a0, a1])
    if (b0 < b1) marks.new.unshift([b0, b1])
  }
  let [aEnd, bEnd] = [a.length, b.length]
  for (let i = x.length, j = y.length; i && j; ) {
    const here = best[i * width + j]
    if (x[i - 1].text === y[j - 1].text && here === best[(i - 1) * width + j - 1] + worth(i - 1, j - 1)) {
      i--
      j--
      between(x[i].end, aEnd, y[j].end, bEnd)
      aEnd = x[i].start
      bEnd = y[j].start
    } else if (here === best[i * width + j - 1]) j--
    else i--
  }
  between(0, aEnd, 0, bEnd)
  return { old: byLine(old, marks.old), new: byLine(next, marks.new) }
}

/** The marks of a text cut into its lines. */
function byLine(lines: string[], marks: [number, number][]): LineMarks[] {
  let start = 0
  return lines.map((line) => {
    const end = start + line.length
    const here = marks.filter(([from, to]) => from <= end && to > start)
    const ranges = here.map(([from, to]): [number, number] => [Math.max(from, start) - start, Math.min(to, end) - start]).filter(([from, to]) => from < to)
    const toEnd = here.some(([, to]) => to > end)
    start = end + 1
    return { ranges, toEnd }
  })
}
