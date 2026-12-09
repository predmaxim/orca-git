import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changeBlocks, hiddenBefore } from './diffmodel.ts'
import type { DiffHunk } from '../shared/protocol.ts'

const ctx = { add: false, del: false }
const add = { add: true, del: false }
const del = { add: false, del: true }
const both = { add: true, del: true }

test('a block of changes is added, deleted or modified by the lines in it', () => {
  assert.deepEqual(changeBlocks([add, add]), [{ start: 0, end: 1, kind: 'added' }])
  assert.deepEqual(changeBlocks([del]), [{ start: 0, end: 0, kind: 'deleted' }])
  assert.deepEqual(changeBlocks([del, add]), [{ start: 0, end: 1, kind: 'modified' }])
  // A side-by-side row with both sides changed.
  assert.deepEqual(changeBlocks([ctx, both, ctx]), [{ start: 1, end: 1, kind: 'modified' }])
})

test('context between changes makes two blocks; no rows make none', () => {
  assert.deepEqual(changeBlocks([ctx, add, ctx, ctx, del, del]), [
    { start: 1, end: 1, kind: 'added' },
    { start: 4, end: 5, kind: 'deleted' }
  ])
  assert.deepEqual(changeBlocks([]), [])
  assert.deepEqual(changeBlocks([ctx, ctx]), [])
})

test('a fold row counts the unchanged lines git left out above each hunk', () => {
  const lines = (spec: string) => spec.split('').map((kind) => ({ kind: kind as ' ' | '+' | '-', text: '' }))
  const hunks: DiffHunk[] = [
    { oldStart: 40, newStart: 40, section: '', lines: lines('  --+ -+') },
    { oldStart: 80, newStart: 79, section: '', lines: lines(' - ') }
  ]
  // The first hunk covers old lines 40-45 (context and deletions); 46-79 are left out before the second.
  assert.deepEqual(hiddenBefore(hunks), [39, 34])
  assert.deepEqual(hiddenBefore([{ oldStart: 1, newStart: 1, section: '', lines: lines(' +') }]), [0])
  // An added file goes by its new side.
  assert.deepEqual(hiddenBefore([{ oldStart: 0, newStart: 1, section: '', lines: lines('++') }]), [0])
})
