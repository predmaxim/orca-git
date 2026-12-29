import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scrollMap } from './scrollmap.ts'

// 200 px both, 100 px only new, 300 px both, 60 px only old, 400 px both; the view is 300 px, its level line 100 px down.
const parts = [{ old: 200, new: 200 }, { old: 0, new: 100 }, { old: 300, new: 300 }, { old: 60, new: 0 }, { old: 400, new: 400 }]
const map = scrollMap(parts, 300)
const both = (at: number) => [map.offset('old', at), map.offset('new', at)]

test('the halves move together, and the one without lines waits at a block of the other', () => {
  assert.deepEqual(both(0), [0, 0])
  assert.deepEqual(both(100), [100, 100])
  // The level line crosses the added block: the old half waits.
  assert.deepEqual(both(150), [100, 150])
  assert.deepEqual(both(200), [100, 200])
  assert.deepEqual(both(500), [400, 500])
  assert.deepEqual(both(560), [460, 500])
})

test('each half stops at its end, and the scroll goes as far as the further one', () => {
  assert.equal(map.total, 1060)
  // The old half is 960 px, the new one 1000 px high.
  assert.equal(map.offset('old', map.limit.old), 660)
  assert.equal(map.offset('new', map.limit.new), 700)
  assert.ok(map.offset('old', map.limit.old - 1) < 660 && map.offset('new', map.limit.new - 1) < 700)
  assert.deepEqual(both(5000), [660, 700])
})

test('no half ever moves back while the scroll goes down', () => {
  for (let at = 1; at < 1000; at++) {
    const [a, b] = [both(at - 1), both(at)]
    assert.ok(b[0] >= a[0] && b[1] >= a[1], `at ${at}`)
  }
})

test('a scroll that puts a line of a half where it is wanted', () => {
  // The line 450 px down the new half, 40 px under the top of the view.
  const at = map.to('new', 450, 40)
  assert.equal(450 - map.offset('new', at), 40)
  assert.equal(map.to('new', 20, 40), 0, 'the top of the file cannot come lower')
  assert.equal(map.offset('new', map.to('new', 990, 0)), 700, 'nor its end higher than the view')
})

test('the shared height of a line: past the other half\'s block above it', () => {
  assert.equal(map.level('old', 200), 300)
  assert.equal(map.level('new', 200), 200)
  assert.equal(map.level('new', 600), 660)
})

test('one that fits does not scroll; a single half scrolls as a page does', () => {
  assert.deepEqual(scrollMap([{ old: 100, new: 250 }], 300).limit, { old: 0, new: 0 })
  const single = scrollMap([{ old: 0, new: 500 }, { old: 0, new: 500 }], 300)
  assert.equal(single.limit.new, 700)
  assert.equal(single.offset('new', 333), 333)
  assert.deepEqual(scrollMap([], 300).limit, { old: 0, new: 0 })
})
