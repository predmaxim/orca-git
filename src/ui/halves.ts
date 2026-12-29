import type { NoteSide } from '../shared/protocol.ts'
import type { ChangeKind } from './diffmodel.ts'
import { h } from './dom.ts'
import { scrollMap, type ScrollMap } from './scrollmap.ts'

/** A stretch in one half: its lines (and cards), and the numbers beside each run of them, which stand in a column of their own. */
export interface PartSide { el: HTMLElement; nums: [beside: HTMLElement, numbers: HTMLElement][] }
/** A stretch of the diff; a diff of one half has only its `new` side. */
export interface Part { kind: 'same' | 'fold' | 'cards' | ChangeKind; old?: PartSide; new: PartSide }

export interface Halves {
  /** Draws other stretches in place of those shown, scrolled sideways as they were. */
  show(lines: HTMLElement, parts: Part[]): void
  /** Takes the stretches out: the body shows something else. */
  clear(): void
  /** Measures again now, not once the browser reports the new sizes. */
  measure(): void
  scrollTo(at: number): void
  /** Scrolls the start of a stretch to the level line, a third of the view down. */
  toPart(index: number): void
  /** Where the lines from one element to another are on the shared scroll, of `total`. */
  span(from: HTMLElement, to: HTMLElement): [number, number]
  partSpan(index: number): [number, number]
  /** The next stretch in `direction` that `is` takes, from the level line; round from the last to the first. */
  next(direction: 1 | -1, is: (index: number) => boolean): number | null
  total(): number
  /** Brings an element of a half into view; one in view stays with `nearest`. False for an element that is not in a half. */
  reveal(el: Element, block: 'nearest' | 'center'): boolean
  /** Runs `change`, a new size of the code, with the line at the top of the view kept in its place. */
  keep(change: () => void): void
  /** Forgets how far the halves are scrolled sideways: another file. */
  reset(): void
  dispose(): void
}

const SVG = 'http://www.w3.org/2000/svg'
const SIDES = ['old', 'new'] as const
const other = (side: NoteSide): NoteSide => (side === 'old' ? 'new' : 'old')
/** As WebStorm draws its connectors: the curve leaves each side level for this share of the way. */
const BEND = 0.3

/** The halves of a diff in `body`, which scrolls them down together; `changed` is called when the heights did. */
export function mountHalves(body: HTMLElement, changed: () => void): Halves {
  /** Gives the body the height to scroll through; the halves stay in view and move under it (scrollmap.ts). */
  const range = h('div', { class: 'd-range' })
  let shown: { lines: HTMLElement; parts: Part[]; half: Partial<Record<NoteSide, { el: HTMLElement; col: HTMLElement; text: HTMLElement }>>; links: SVGSVGElement | null } | null = null
  let map: ScrollMap = scrollMap([], 0)
  /** How far each half is scrolled sideways, as set or last seen here: a scroll event with another value is the user's. */
  const across: Record<NoteSide, number> = { old: 0, new: 0 }
  /** The half that leads sideways, and whether the other has caught up with it. */
  let leader: NoteSide = 'new'
  let together = true
  let glide = 0
  /** The half the wheel turns over: it stops the scroll down at its own end. */
  let over: NoteSide | null = null
  let last = 0
  let jumped: { index: number; at: number } | null = null

  function draw(): void {
    if (!shown) return
    const at = body.scrollTop
    const down = { old: map.offset('old', at), new: map.offset('new', at) }
    for (const side of SIDES) {
      const half = shown.half[side]
      // On whole pixels of the screen: between them the text would blur.
      if (half) half.col.style.transform = `translateY(${-Math.round(down[side] * devicePixelRatio) / devicePixelRatio}px)`
    }
    if (shown.links) link(shown.links, shown.parts, down)
  }

  /** The connectors between the halves: a band per block of changes, a line per fold. */
  function link(links: SVGSVGElement, parts: Part[], down: Record<NoteSide, number>): void {
    const { clientWidth: width, clientHeight: height } = links
    const [near, far] = [width * BEND, width * (1 - BEND)]
    let y = { old: -down.old, new: -down.new }
    let bands = ''
    for (const [i, { kind }] of parts.entries()) {
      const { old: a, new: b } = y
      y = { old: a + heights[i].old, new: b + heights[i].new }
      if (kind === 'same' || kind === 'cards' || Math.max(y.old, y.new) < 0) continue
      if (Math.min(a, b) > height) break
      if (kind === 'fold') {
        const [from, to] = [(a + y.old) / 2, (b + y.new) / 2]
        bands += `<path class="fold" d="M0,${from}C${near},${from} ${far},${to} ${width},${to}"/>`
      } else bands += `<path class="${kind}" d="M0,${a}C${near},${a} ${far},${b} ${width},${b}V${y.new}C${far},${y.new} ${near},${y.old} 0,${y.old}Z"/>`
    }
    links.lastElementChild!.innerHTML = bands
  }

  let heights: Record<NoteSide, number>[] = []

  function measure(): void {
    // Out of view (a held editor stands alone) everything is 0 high: the scroll would be lost.
    if (!shown || !body.clientHeight) return
    const { half, parts, lines } = shown
    const wrap = lines.classList.contains('wrap')
    // Everything is read first, then written: a write between two reads would lay the page out again.
    const tops: [HTMLElement, number, number[] | null][] = []
    heights = parts.map(() => ({ old: 0, new: 0 }))
    for (const side of SIDES) {
      const top = half[side]?.text.getBoundingClientRect().top ?? 0
      for (const [i, part] of parts.entries()) {
        const here = part[side]
        if (!here || !half[side]) continue
        heights[i][side] = here.el.getBoundingClientRect().height
        for (const [beside, numbers] of here.nums)
          tops.push([numbers, beside.getBoundingClientRect().top - top, wrap && beside.classList.contains('d-run') ? Array.from(beside.children, (row) => row.getBoundingClientRect().height) : null])
      }
    }
    const view = Math.min(...SIDES.flatMap((side) => half[side]?.el.clientHeight ?? []))
    map = scrollMap(heights, view)
    for (const [numbers, top, rows] of tops) {
      numbers.style.top = `${top}px`
      // A wrapped line is taller than its number.
      rows?.forEach((height, i) => ((numbers.children[i] as HTMLElement).style.height = `${height}px`))
    }
    range.style.height = `${Math.ceil(Math.max(map.limit.old, map.limit.new))}px`
    draw()
    changed()
  }

  const room = (side: NoteSide) => {
    const el = shown?.half[side]?.el
    return el ? el.scrollWidth - el.clientWidth : 0
  }

  /** Puts the other half where the leading one is, as far as it goes; one that was ahead glides back instead of jumping. */
  function follow(): void {
    cancelAnimationFrame(glide)
    const side = other(leader)
    const el = shown?.half[side]?.el
    if (!el) return
    const to = Math.min(across[leader], room(side))
    const gap = to - across[side]
    if (Math.abs(gap) < 1 || matchMedia('(prefers-reduced-motion: reduce)').matches) together = true
    across[side] = together ? to : across[side] + gap * 0.25
    el.scrollLeft = across[side]
    if (!together) glide = requestAnimationFrame(follow)
  }

  function onAcross(side: NoteSide, el: HTMLElement): void {
    if (Math.abs(el.scrollLeft - across[side]) < 1) return
    const before = across[side]
    across[side] = el.scrollLeft
    if (!shown?.half[other(side)]) return
    // The other half went on alone while this one stood at its end.
    if (leader !== side) together = Math.abs(across[other(side)] - before) < 2
    leader = side
    follow()
  }

  body.addEventListener('scroll', () => {
    const limit = over && Math.max(last, Math.ceil(map.limit[over]))
    if (limit !== null && body.scrollTop > limit) body.scrollTop = limit
    last = body.scrollTop
    draw()
  }, { passive: true })
  const leads = (event: Event) => (over = (event.target as Element | null)?.closest?.<HTMLElement>('.d-half')?.dataset.side as NoteSide | undefined ?? null)
  body.addEventListener('wheel', leads, { passive: true })
  // The scroll bar and the keys go through the whole diff, whatever the wheel was over before.
  const free = () => (over = null)
  body.addEventListener('pointerdown', free)
  body.addEventListener('keydown', free)
  // Tab goes to a button of a card out of view: the browser does not know how the halves move under the scroll. A press is left
  // alone: a card that moved under it would lose the click.
  body.addEventListener('focusin', (event) => !body.matches(':active') && reveal(event.target as Element, 'nearest'))

  // A selection stays in the half it starts in, as in an editor of its own: with the pointer past its edge it ends on the line
  // level with the pointer, or on the last one in view. The browser would take the other half's text too, or everything to the
  // end of this one; it sets the selection anew each frame of a drag, so this is done after it, each frame too.
  body.addEventListener('mousedown', (event) => {
    // From the code: a card's field has a selection of its own.
    const half = event.button === 0 ? (event.target as Element).closest('.d-code')?.closest<HTMLElement>('.d-half') : null
    const text = half?.querySelector('.d-text')
    if (!text || !shown?.half.old) return
    let at: MouseEvent = event
    let frame = 0
    const hold = () => {
      const box = half.getBoundingClientRect()
      const numbers = half.querySelector<HTMLElement>('.d-nums')!.getBoundingClientRect()
      const [left, right] = half.dataset.side === 'old' ? [box.left, numbers.left] : [numbers.right, box.right]
      const x = Math.max(left + 1, Math.min(at.clientX, right - 1))
      const y = Math.max(box.top + 1, Math.min(at.clientY, box.top + half.clientHeight - 1))
      frame = x === at.clientX && y === at.clientY ? 0 : requestAnimationFrame(hold)
      if (!frame) return
      const caret = document.caretPositionFromPoint(x, y)
      if (caret && text.contains(caret.offsetNode) && getSelection()?.anchorNode) getSelection()!.extend(caret.offsetNode, caret.offset)
    }
    const move = (next: MouseEvent) => {
      at = next
      if (!frame) frame = requestAnimationFrame(hold)
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', () => {
      removeEventListener('mousemove', move)
      cancelAnimationFrame(frame)
    }, { once: true, capture: true })
  })

  const sizes = new ResizeObserver(measure)

  function scrollTo(at: number): void {
    over = null
    body.scrollTop = at
    last = body.scrollTop
    draw()
  }

  /** The half an element is in, and how far down it is. */
  function place(el: Element): { side: NoteSide; top: number; height: number } | null {
    const side = el.closest<HTMLElement>('.d-half')?.dataset.side as NoteSide | undefined
    const text = side && shown?.half[side]?.text
    if (!text || !text.contains(el)) return null
    const rect = el.getBoundingClientRect()
    return { side, top: rect.top - text.getBoundingClientRect().top, height: rect.height }
  }

  function reveal(el: Element, block: 'nearest' | 'center'): boolean {
    const at = place(el)
    if (!at) return false
    const view = shown!.half[at.side]!.el.clientHeight
    const now = at.top - map.offset(at.side, body.scrollTop)
    if (block === 'center' && at.height < view) scrollTo(map.to(at.side, at.top, (view - at.height) / 2))
    else if (now < 0 || at.height > view) scrollTo(map.to(at.side, at.top, 0))
    else if (now + at.height > view) scrollTo(map.to(at.side, at.top, view - at.height))
    return true
  }

  return {
    show(lines, parts) {
      sizes.disconnect()
      const two = parts.some((part) => part.old)
      const half: NonNullable<typeof shown>['half'] = {}
      for (const side of SIDES) {
        if (side === 'old' && !two) continue
        const text = h('div', { class: 'd-text' }, ...parts.map((part) => part[side]!.el))
        const nums = h('div', { class: 'd-nums', 'aria-hidden': 'true' }, ...parts.flatMap((part) => part[side]!.nums.map(([, numbers]) => numbers)))
        const col = h('div', { class: 'd-col' }, ...(two && side === 'old' ? [text, nums] : [nums, text]))
        const el = h('div', { class: 'd-half', dataset: { side } }, h('div', { class: 'd-clip' }, col))
        el.addEventListener('scroll', () => onAcross(side, el), { passive: true })
        half[side] = { el, col, text }
      }
      const links = two ? document.createElementNS(SVG, 'svg') : null
      if (links) {
        links.setAttribute('class', 'd-links')
        links.setAttribute('aria-hidden', 'true')
        // A change goes from the color of the old side to that of the new one: the same in WebStorm's colors, not in Orca's.
        links.innerHTML = '<defs><linearGradient id="d-modified"><stop class="old"/><stop offset="1" class="new"/></linearGradient></defs><g></g>'
      }
      lines.replaceChildren(...(half.old ? [half.old.el, links!] : []), half.new!.el)
      shown = { lines, parts, half, links }
      jumped = null
      if (range.previousElementSibling !== lines) body.replaceChildren(lines, range)
      measure()
      for (const side of SIDES) {
        const el = half[side]?.el
        if (!el) continue
        el.scrollLeft = across[side]
        across[side] = el.scrollLeft
        sizes.observe(half[side]!.text)
      }
      sizes.observe(body)
    },
    clear() {
      sizes.disconnect()
      cancelAnimationFrame(glide)
      shown = null
    },
    measure,
    scrollTo,
    toPart(index) {
      scrollTo(map.toStart(index))
      jumped = { index, at: body.scrollTop }
    },
    span(from, to) {
      const [a, b] = [place(from), place(to)]
      return a && b ? [map.level(a.side, a.top), map.level(b.side, b.top) + b.height] : [0, 0]
    },
    partSpan: (index) => [map.starts[index], map.starts[index + 1] ?? map.total],
    next(direction, is) {
      const all = shown?.parts.flatMap((_, i) => (is(i) ? [i] : [])) ?? []
      if (!all.length) return null
      const line = body.scrollTop + map.line
      // Pressed again where the last jump ended: the one after it, also at the end of the file, where the scroll goes no further.
      const from = jumped?.at === body.scrollTop ? jumped.index : null
      const found = direction > 0
        ? all.find((i) => (from === null ? map.starts[i] > line + 2 : i > from))
        : all.findLast((i) => (from === null ? map.starts[i] < line - 2 : i < from))
      return found ?? (direction > 0 ? all[0] : all[all.length - 1])
    },
    total: () => map.total,
    reveal,
    keep(change) {
      const half = shown?.half.new
      const box = body.getBoundingClientRect()
      // Right of the numbers: the line at the top of the new half.
      const row = half && document.elementFromPoint(half.el.getBoundingClientRect().left + (half.col.firstElementChild as HTMLElement).offsetWidth + 1, box.top + 1)?.closest('.d-code, .d-fold, .d-card')
      const top = row ? row.getBoundingClientRect().top - box.top : 0
      change()
      measure()
      const at = row && place(row)
      if (at) scrollTo(map.to(at.side, at.top, top))
    },
    reset() {
      across.old = across.new = 0
      together = true
    },
    dispose() {
      sizes.disconnect()
      cancelAnimationFrame(glide)
    }
  }
}
