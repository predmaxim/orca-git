import { t } from '../shared/i18n.ts'
import { h } from './dom.ts'
import { showMenu } from './menu.ts'

export interface FileMark {
  row: HTMLElement
  path: string
  comment: boolean
  draft: boolean
}

export function focusedMark(pane: HTMLElement): string | undefined {
  return pane.querySelector<HTMLElement>('.ft-mark:focus .ft-tick')?.dataset.path
}

/** Places the ticks alongside the native scrollbar. Each group is a single button with a choice of files when their hit areas touch. */
export function mountFileMarks(tree: HTMLElement, marks: FileMark[], reveal: (path: string) => void, previousFocus?: string): void {
  const rail = h('div', { class: 'ft-marks' })
  tree.after(rail)
  const minThumb = parseFloat(getComputedStyle(tree, '::-webkit-scrollbar-thumb').minHeight)
  const files = marks.map((mark) => ({
    ...mark,
    label: t(mark.comment && mark.draft ? 'fileMarkBoth' : mark.comment ? 'fileMarkComment' : 'fileMarkDraft', { path: mark.path })
  }))
  let lastHeight = -1
  let lastWidth = -1

  function draw(): void {
    const height = tree.clientHeight
    if (height === lastHeight && tree.clientWidth === lastWidth) return
    lastHeight = height
    lastWidth = tree.clientWidth
    if (!height) return
    const top = tree.getBoundingClientRect().top - tree.scrollTop
    const limit = tree.scrollHeight - height
    const thumb = Math.min(height, Math.max(minThumb, height * height / tree.scrollHeight))
    const positions = files.map(({ row }) => {
      const rect = row.getBoundingClientRect()
      const center = rect.top - top + rect.height / 2
      const scroll = Math.max(0, Math.min(limit, center - height / 2))
      return limit ? thumb / 2 + scroll / limit * (height - thumb) : center
    })
    const focus = previousFocus ?? focusedMark(rail)
    previousFocus = undefined
    rail.style.top = `${tree.offsetTop}px`
    rail.style.right = `${tree.offsetWidth - tree.clientWidth}px`
    const buttons: HTMLButtonElement[] = []
    const hit = 12
    for (let start = 0; start < marks.length;) {
      let end = start + 1
      const first = positions[start]
      while (end < marks.length && positions[end] - first < hit) end++
      const last = positions[end - 1]
      // In a dense strip each button's hit area ends halfway to the next group.
      const from = Math.max(first - hit / 2, start ? (positions[start - 1] + first) / 2 : 0)
      const to = Math.min(last + hit / 2, end < marks.length ? (last + positions[end]) / 2 : height)
      const choices = files.slice(start, end)
      const title = choices.map(({ label }) => label).join('\n')
      const button = h('button', {
        type: 'button', class: 'ft-mark', title, 'aria-label': title, 'aria-haspopup': choices.length > 1 ? 'menu' : undefined,
        style: `top:${from}px;height:${to - from}px`
      })
      for (let i = start; i < end; i++) {
        const { path, comment, draft } = marks[i]
        button.append(h('span', { class: `ft-tick${comment ? ' comment' : ''}${draft ? ' draft' : ''}`, dataset: { path }, style: `top:${positions[i] - from}px` }))
      }
      button.onclick = () => {
        if (choices.length === 1) return reveal(choices[0].path)
        const rect = button.getBoundingClientRect()
        showMenu(rect.left, rect.bottom, choices.map(({ path, label }) => ({ label, run: () => reveal(path) })), button)
      }
      buttons.push(button)
      start = end
    }
    rail.replaceChildren(...buttons)
    if (focus) rail.querySelector(`[data-path="${CSS.escape(focus)}"]`)?.closest('button')?.focus({ preventScroll: true })
  }

  rail.addEventListener('wheel', (event) => {
    if (event.ctrlKey) return
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? tree.clientHeight : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 24 : 1
    tree.scrollBy(event.deltaX * unit, event.deltaY * unit)
    event.preventDefault()
  }, { passive: false })
  draw()
  const observer = new ResizeObserver(() => {
    if (tree.isConnected) draw()
    else observer.disconnect()
  })
  observer.observe(tree)
}
