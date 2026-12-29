import type { ChangeKind } from './diffmodel.ts'
import { h } from './dom.ts'

/** A mark of the map: where it is from its top to its bottom, asked anew at each drawing, as opened cards and wrapped lines move it. */
export interface OverviewMark { span(): [top: number, bottom: number]; go(): void; kind: ChangeKind | 'note' | 'note-resolved'; title: string }

/** Where a mark of the content from `top` to `bottom` goes in a strip `height` high for content `total` high: scaled, at least `min` high, whole inside the strip. */
export function stripSpan(top: number, bottom: number, total: number, height: number, min: number): { top: number; height: number } {
  if (total <= 0) return { top: 0, height: min }
  const scale = height / total
  const size = Math.max(min, (bottom - top) * scale)
  return { top: Math.max(0, Math.min(top * scale, height - size)), height: size }
}

/** The map of a file `total()` high: a strip of marks to put next to it; a click on a mark goes there. `draw` follows a change of the heights. */
export function mountOverview(total: () => number): { el: HTMLElement; set(marks: OverviewMark[]): void; draw(): void } {
  // Screen readers go by F7 and the Notes list instead.
  const el = h('div', { class: 'diff-overview', 'aria-hidden': 'true', hidden: true })
  let marks: OverviewMark[] = []

  function draw(): void {
    const height = el.clientHeight
    el.replaceChildren(
      ...marks.map((mark) => {
        const span = stripSpan(...mark.span(), total(), height, mark.kind.startsWith('note') ? 3 : 2)
        return h('div', { class: `ov-${mark.kind}`, title: mark.title, style: `top: ${span.top}px; height: ${span.height}px`, onclick: mark.go })
      })
    )
  }

  return {
    el,
    /** The marks of what is shown now, the notes last so they draw over the changes; none hides the strip. */
    set(next) {
      marks = next
      el.hidden = !next.length
      draw()
    },
    draw
  }
}
