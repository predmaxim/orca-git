import type { NoteSide } from '../shared/protocol.ts'

/** How high a stretch of the diff is in each half. */
export type Heights = Record<NoteSide, number>

/**
 * One scroll for two halves of different heights. The scroll goes through the stretches one after another, each as long as its
 * higher side; a line a third of the view down is kept level in both halves, and where a half has no lines it waits. So no half
 * moves back while the scroll goes down, and each stops at its own end.
 */
export interface ScrollMap {
  /** The length of all stretches. */
  total: number
  /** How far down the view the halves are kept level. */
  line: number
  /** Where each stretch starts. */
  starts: number[]
  /** The scroll at which each half reaches its end. */
  limit: Heights
  /** How far down a half is at `scroll`. */
  offset(side: NoteSide, scroll: number): number
  /** The scroll that puts the line `y` px down a half `at` px under the top of the view, as near as the ends of the file let it. */
  to(side: NoteSide, y: number, at: number): number
  /** The scroll that brings the start of a stretch to the level line. */
  toStart(index: number): number
  /** The shared height of the line `y` px down a half. */
  level(side: NoteSide, y: number): number
}

/** The last index whose value is at most `value`, in a rising list that starts with 0. */
function lastAtMost(list: number[], value: number): number {
  let low = 0
  let high = list.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (list[middle] <= value) low = middle
    else high = middle - 1
  }
  return low
}

export function scrollMap(parts: Heights[], view: number): ScrollMap {
  const starts = [0]
  const tops = { old: [0], new: [0] }
  for (const [i, part] of parts.entries()) {
    starts.push(starts[i] + Math.max(part.old, part.new))
    for (const side of ['old', 'new'] as const) tops[side].push(tops[side][i] + part[side])
  }
  const total = starts[parts.length]
  const line = view / 3
  const end = (side: NoteSide) => Math.max(0, tops[side][parts.length] - view)
  const down = (side: NoteSide, at: number) => {
    const i = lastAtMost(starts, at)
    return i === parts.length ? tops[side][i] : tops[side][i] + Math.min(at - starts[i], parts[i][side])
  }
  /** The first shared height at which a half is `y` px down. */
  const reach = (side: NoteSide, y: number) => {
    const i = tops[side].findIndex((top) => top >= y)
    return i < 0 ? total : i === 0 ? 0 : starts[i - 1] + y - tops[side][i - 1]
  }
  const offset = (side: NoteSide, scroll: number) => Math.min(end(side), Math.max(0, down(side, scroll + line) - line))
  const stop = (side: NoteSide) => (end(side) ? reach(side, end(side) + line) - line : 0)
  const limit = { old: stop('old'), new: stop('new') }
  const within = (scroll: number) => Math.max(0, Math.min(scroll, Math.max(limit.old, limit.new)))
  return {
    total,
    line,
    starts: starts.slice(0, -1),
    limit,
    offset,
    to: (side, y, at) => within(reach(side, y - at + line) - line),
    toStart: (index) => within(starts[index] - line),
    level: (side, y) => {
      const i = lastAtMost(tops[side], y)
      return i === parts.length ? total : starts[i] + y - tops[side][i]
    }
  }
}
