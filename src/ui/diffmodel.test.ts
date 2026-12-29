import assert from 'node:assert/strict'
import { test } from 'node:test'
import { declaredName, segments, wordChanges, type Segment } from './diffmodel.ts'
import { fromWire } from '../shared/diffwire.ts'

/** Hunks as the worker sends them, `[oldStart, newStart, text, section]` each. */
const hunks = (...list: [number, number, string, string?][]) =>
  fromWire({ path: 'a.ts', binary: false, truncated: false, hunks: list.map(([oldStart, newStart, text, section = '']) => ({ oldStart, newStart, section, text })) }).hunks

const lines = (from: number, to: number, text = (n: number) => `  line ${n}`) => Array.from({ length: to - from + 1 }, (_, i) => ' ' + text(from + i)).join('\n')

/** `same 1-3`, `added +4`, `modified -5 +5,6`, `fold 8 x6 name`. */
const brief = (list: Segment[]) =>
  list.map((s) => {
    if (s.kind === 'same') return `same ${s.lines[0].new}-${s.lines[s.lines.length - 1].new}`
    if (s.kind === 'fold') return `fold ${s.from} x${s.count ?? '?'}${s.name ? ` ${s.name}` : ''}`
    return [s.kind, s.old.length && `-${s.old.map((l) => l.old)}`, s.new.length && `+${s.new.map((l) => l.new)}`].filter(Boolean).join(' ')
  })

test('a run of changed lines is one block, added, deleted or modified by what is in it', () => {
  assert.deepEqual(brief(segments(hunks([1, 1, ' a\n+b\n c\n-d\n e\n-f\n-g\n+h']))), ['same 1-1', 'added +2', 'same 3-3', 'deleted -3', 'same 4-4', 'modified -5,6 +5'])
  assert.deepEqual(brief(segments(hunks([0, 1, '+a\n+b']))), ['added +1,2'])
  assert.deepEqual(segments([]), [])
})

test('four lines stay around a change, the rest folds: the lines git left out and the fifth it sent', () => {
  const list = segments(hunks([10, 10, `${lines(10, 14)}\n+new\n${lines(15, 19)}`], [60, 61, `${lines(61, 65)}\n-gone\n${lines(66, 68)}`]))
  assert.deepEqual(brief(list), ['fold 1 x10', 'same 11-14', 'added +15', 'same 16-19', 'fold 20 x42', 'same 62-65', 'deleted -65', 'same 66-68'])
})

test('the file goes on after the last change only when git sent a fifth line; how far is not known', () => {
  assert.deepEqual(brief(segments(hunks([1, 1, `+new\n${lines(1, 4)}`]))), ['added +1', 'same 2-5'])
  assert.deepEqual(brief(segments(hunks([1, 1, `+new\n${lines(1, 5)}`]))), ['added +1', 'same 2-5', 'fold 6 x?'])
})

test('one hidden line is shown: the fold would take its place', () => {
  assert.deepEqual(brief(segments(hunks([1, 1, `+a\n${lines(1, 9)}\n+b`]))), ['added +1', 'same 2-10', 'added +11'])
  assert.deepEqual(brief(segments(hunks([1, 1, `+a\n${lines(1, 10)}\n+b`]))), ['added +1', 'same 2-5', 'fold 6 x2', 'same 8-11', 'added +12'])
})

test('an opened fold shows its lines when they are known, and stays closed when they are not', () => {
  const whole = hunks([1, 1, `+a\n${lines(1, 30)}\n+b\n${lines(31, 60)}`])
  assert.deepEqual(brief(segments(whole, { whole: true })), ['added +1', 'same 2-5', 'fold 6 x22', 'same 28-31', 'added +32', 'same 33-36', 'fold 37 x26'])
  assert.deepEqual(brief(segments(whole, { whole: true, opened: new Set([6]) })), ['added +1', 'same 2-31', 'added +32', 'same 33-36', 'fold 37 x26'])
  assert.deepEqual(brief(segments(whole, { whole: true, opened: new Set([37]) })).at(-1), 'same 33-62')
  assert.deepEqual(brief(segments(whole, { whole: true, context: Infinity })), ['added +1', 'same 2-31', 'added +32', 'same 33-62'])
  const parts = hunks([40, 40, `${lines(40, 44)}\n+a`])
  assert.deepEqual(brief(segments(parts, { opened: new Set([1]) }))[0], 'fold 1 x40')
})

test('a fold is named by the declaration it hides, when the code under it is still inside', () => {
  const body = `${lines(40, 44)}\n+a`
  assert.equal(brief(segments(hunks([40, 40, body, 'export const usePlayer = () => {'])))[0], 'fold 1 x40 usePlayer')
  // Under the fold another declaration starts: git names the one that has ended.
  const next = lines(40, 44, (n) => (n === 41 ? 'export function save() {' : `  line ${n}`))
  assert.equal(brief(segments(hunks([40, 40, `${next}\n+a`, 'export const usePlayer = () => {'])))[0], 'fold 1 x40')
  // The declaration shows above the fold.
  const first = `+a\n ${'export const usePlayer = () => {'}\n${lines(2, 5)}`
  assert.equal(brief(segments(hunks([1, 1, first], [40, 41, body, 'export const usePlayer = () => {'])))[2], 'fold 6 x36')
  // With the whole file there is no git header: the name comes from the hidden lines.
  const whole = `+a\n${lines(1, 9)}\n enum Mode {\n${lines(11, 20)}\n+b`
  assert.equal(brief(segments(hunks([1, 1, whole]), { whole: true }))[2], 'fold 6 x12 Mode')
})

test('the name of a declaration in several languages', () => {
  const names: [string, string][] = [
    ['export const usePlayer = () => {', 'usePlayer'],
    ['export default async function load(id: string) {', 'load'],
    ['export enum Mode {', 'Mode'],
    ['def upload(self, file):', 'upload'],
    ['func (s *Server) Run(ctx context.Context) error {', 'Run'],
    ['pub(crate) fn parse(input: &str) -> Ast {', 'parse'],
    ['public static class Orders {', 'Orders'],
    ['jobs:', 'jobs:'],
    ['int main(void) {', 'int main(void)']
  ]
  for (const [text, name] of names) assert.equal(declaredName(text), name)
})

/** The text with its marks in brackets, `$` where one runs to the end of the line. */
const marked = (text: string[], marks: ReturnType<typeof wordChanges>, side: 'old' | 'new') =>
  text.map((line, i) => {
    const { ranges, toEnd } = marks![side][i]
    let out = ''
    let at = 0
    for (const [from, to] of ranges) {
      out += line.slice(at, from) + '[' + line.slice(from, to) + ']'
      at = to
    }
    return out + line.slice(at) + (toEnd ? '$' : '')
  })

test('changed words are found over the whole block, punctuation goes with the words next to it', () => {
  const old = ['  title: event.track.title,', '  message: event.track.message ?? undefined,']
  const next = ['  title: trackTitle(event.track),']
  const marks = wordChanges(old, next)
  assert.deepEqual(marked(old, marks, 'old'), ['  title: [event.track.title,]$', '[  message: ]event.track[.message ?? undefined],'])
  assert.deepEqual(marked(next, marks, 'new'), ['  title: [trackTitle(]event.track[)],'])
})

test('words added at the end run on over the line break', () => {
  const old = ['    label: tags.title,']
  const next = ['    label: tags.title ?? file.name,', '    length: duration(tags, file.size),']
  const marks = wordChanges(old, next)
  assert.deepEqual(marked(old, marks, 'old'), old)
  assert.deepEqual(marked(next, marks, 'new'), ['    label: tags.title[ ?? file.name,]$', '[    length: duration(tags, file.size)],'])
})

test('a changed indent is marked; no word in common marks nothing', () => {
  const marks = wordChanges(['  run()'], ['      run()'])
  assert.deepEqual(marked(['      run()'], marks, 'new'), ['  [    ]run()'])
  assert.equal(wordChanges(['alpha beta'], ['gamma']), null)
  assert.equal(wordChanges(['a'], []), null)
  assert.equal(wordChanges(['x '.repeat(3000)], ['x '.repeat(3000)]), null, 'too many words to compare')
})
