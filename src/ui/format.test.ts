import assert from 'node:assert/strict'
import { test } from 'node:test'
import { branchFilter } from './format.ts'

test('a click filters by one branch or shows all again; Ctrl+click adds or removes one', () => {
  assert.deepEqual(branchFilter([], 'refs/heads/a', false), ['refs/heads/a'])
  assert.deepEqual(branchFilter(['refs/heads/a'], 'refs/heads/a', false), [])
  assert.deepEqual(branchFilter(['refs/heads/a', 'refs/heads/b'], 'refs/heads/a', false), ['refs/heads/a'])
  assert.deepEqual(branchFilter([], 'refs/heads/a', true), ['refs/heads/a'])
  assert.deepEqual(branchFilter(['refs/heads/a'], 'refs/heads/b', true), ['refs/heads/a', 'refs/heads/b'])
  assert.deepEqual(branchFilter(['refs/heads/a', 'refs/heads/b'], 'refs/heads/a', true), ['refs/heads/b'])
})
