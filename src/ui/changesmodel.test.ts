import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GONE } from '../shared/changes.ts'
import type { ChangedFile } from '../shared/protocol.ts'
import { boxOf, commitMessage, indexMoves, indexOf, known } from './changesmodel.ts'

test('a message is the title, an empty line and the description, whose inner lines stay as typed', () => {
  assert.equal(commitMessage(' Fix it ', ''), 'Fix it\n')
  assert.equal(commitMessage('Fix it', '\n  - one\n\n# two\n\n'), 'Fix it\n\n  - one\n\n# two\n')
})

test('the box of all files is on only when all of each is in the index; a conflict does not count', () => {
  const box = (...staged: ('all' | 'part' | 'none' | 'conflict')[]) => boxOf(staged.map((s) => ({ staged: s })))
  assert.deepEqual([box('all', 'all', 'conflict'), box('all', 'none'), box('part'), box('none', 'none'), box('conflict'), box()], ['on', 'part', 'part', 'off', 'off', 'off'])
})

test('what another hand did to the index is told apart from the ticks of the user', () => {
  const shown = new Map([['a', '1'], ['b', '1']])
  assert.equal(indexMoves(shown, new Map(shown)), null)
  assert.deepEqual(indexMoves(shown, new Map([['b', '2'], ['c', '1']])), { came: ['c'], went: ['a'], changed: ['b'] })
  // The user ticked d and took a out; an agent staged c in the same moment.
  const now = new Map([['b', '1'], ['c', '1'], ['d', '1']])
  assert.deepEqual(indexMoves(known(shown, now, ['d', 'a']), now), { came: ['c'], went: [], changed: [] })
  assert.equal(indexMoves(known(shown, now, null), now), null)
})

test('two ticks that git makes one rename of, and its untick, are the user\'s own', () => {
  const file = (path: string, index?: string, oldPath?: string): ChangedFile => ({ status: 'M', path, staged: index ? 'all' : 'none', ...(index ? { index } : {}), ...(oldPath ? { oldPath } : {}) })
  const apart = indexOf([file('new', 'n'), file('old')])
  const renamed = indexOf([file('new', 'n', 'old')])
  assert.deepEqual([...renamed], [['new', 'n'], ['old', GONE]])
  assert.equal(indexMoves(known(apart, renamed, ['old']), renamed), null)
  assert.equal(indexMoves(known(renamed, new Map(), ['new', 'old']), new Map()), null)
})
