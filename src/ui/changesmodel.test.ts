import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boxOf, commitMessage, indexMoves, known } from './changesmodel.ts'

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
