import { renderFileTree } from '../src/ui/filetree.ts'
import { buildFileTree } from '../src/shared/filetree.ts'

const expect = (ok, message) => { if (!ok) throw Error(message) }
const near = (actual, expected, message) => expect(Math.abs(actual - expected) <= 1, `${message}: ${actual} vs ${expected}`)
const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
const center = (el) => { const rect = el.getBoundingClientRect(); return rect.top + rect.height / 2 }

async function run() {
  const css = document.createElement('link')
  css.rel = 'stylesheet'
  css.href = '/src/ui/styles.css'
  document.head.append(css)
  await new Promise((resolve) => { css.onload = resolve })
  const pane = document.createElement('div')
  pane.className = 'sec-body'
  pane.style = 'width:320px;height:200px;'
  document.body.append(pane)
  const paths = Array.from({length: 200}, (_, i) => `dir/f${String(i).padStart(3, '0')}.ts`)
  const tree = buildFileTree(paths.map((path) => ({path, status: 'A'})))
  const stored = new Set([0, 1, 80])
  const drafts = new Set([80, 198, 199])
  const host = {
    expanded: new Set(['dir']), current: paths[57], review: true, onToggle: draw,
    open() { throw Error('A file mark opened a diff') },
    notes(file) {
      return stored.has(paths.indexOf(file.path)) ? [{
        id: file.path, path: file.path, start: {line: 1}, end: {line: 1}, rev: '12345678', side: 'new',
        messages: [{id: 'u', author: 'user', body: 'Why?', at: 1}]
      }] : []
    },
    drafts: (file) => drafts.has(paths.indexOf(file.path))
  }
  function draw() { renderFileTree(pane, tree, host) }
  const scroller = () => pane.querySelector('.ft')
  const row = (path) => pane.querySelector(`.ft-row[data-key="${path}"]`)
  const tick = (i) => pane.querySelector(`.ft-tick[data-path="${paths[i]}"]`)
  const press = (i) => {
    const button = tick(i)?.closest('button')
    expect(button, 'each mark is a keyboard-accessible button or menu')
    const rect = tick(i).getBoundingClientRect()
    const target = document.elementFromPoint(rect.left + rect.width / 2, center(tick(i)))
    expect(target?.closest('button') === button, 'mark hit area is accessible beside the native scrollbar')
    target.click()
    const menu = document.querySelector('[role=menu]')
    if (menu) {
      const choice = [...menu.querySelectorAll('[role=menuitem]')].find((item) => item.textContent.includes(paths[i]))
      expect(choice, 'each colliding file has its own choice')
      choice.click()
    }
  }
  draw()
  await frame()
  expect(tick(0) && tick(1) && tick(80) && tick(198) && tick(199), 'all files with comments and drafts have marks')
  expect(tick(80).closest('button').title.includes(paths[80]), 'tooltip names the file')
  expect(/comment|note/i.test(tick(80).closest('button').title) && /draft/i.test(tick(80).closest('button').title), 'tooltip names both types')
  const band = (which) => getComputedStyle(tick(80), which).backgroundColor
  expect(band('::before') !== band('::after') && [band('::before'), band('::after')].every((color) => color !== 'rgba(0, 0, 0, 0)'), 'comment and draft use two visible colors')
  const top = scroller().getBoundingClientRect().top
  near(center(tick(0)) - top, 14, 'minimum 28px thumb at start')
  near(center(tick(199)) - top, 186, 'minimum 28px thumb at end')
  near(center(tick(0)), center(tick(1)), 'two clamped files share their actual track position')
  for (const i of [199, 0, 1, 80]) {
    press(i)
    expect(document.activeElement === row(paths[i]), 'the chosen row receives focus for keyboard navigation')
    expect(row(paths[57]).classList.contains('current'), 'the open file stays selected')
    if (i === 199) near(scroller().scrollTop, scroller().scrollHeight - 200, 'last reachable scroll')
    if (i === 0 || i === 1) near(scroller().scrollTop, 0, 'first reachable scroll')
  }
  near(center(row(paths[80])) - top, 100, 'file centered on click')
  near(center(tick(80)) - top, 14 + 172 * scroller().scrollTop / (scroller().scrollHeight - 200), 'mark centered on the minimum-size thumb')
  scroller().scrollTop += 200
  const kept = scroller().scrollTop
  draw()
  expect(document.activeElement === row(paths[80]) && scroller().scrollTop === kept, 'background redraw preserves keyboard focus and scroll')
  pane.style.height = '450px'
  await frame()
  press(80)
  near(center(row(paths[80])) - top, 225, 'resized panel uses new midpoint')
  const thumb = 450 * 450 / scroller().scrollHeight
  near(center(tick(80)) - top, thumb / 2 + (450 - thumb) * scroller().scrollTop / (scroller().scrollHeight - 450), 'native proportional thumb after resize')
  row('dir').click()
  await frame()
  near(center(tick(80)), center(row('dir')), 'collapsed files aggregate at their visible folder when the tree fits')
  expect(!row(paths[80]), 'folder collapsed')
  press(80)
  near(center(row(paths[80])) - top, 225, 'choosing a hidden file expands its ancestors and centers it')
  for (let i = 0; i < paths.length; i++) drafts.add(i)
  draw()
  const button = tick(80).closest('button')
  button.focus()
  button.click()
  const denseMenu = document.querySelector('[role=menu]')
  expect(denseMenu && !denseMenu.textContent.includes(paths[180]), 'nearby ticks offer only local files in a densely reviewed tree')
  denseMenu.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true}))
  denseMenu.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))
  expect(!denseMenu.isConnected && document.activeElement.matches('.ft-row.file'), 'keyboard selection returns focus to the chosen file')
  drafts.clear()
  stored.clear()
  stored.add(80)
  draw()
  expect(!tick(199) && tick(80), 'the strip reflects removed drafts and comments')
  host.review = false
  draw()
  expect(!tick(80), 'the journal has no file marks')
}
run().then(() => 'ok', (error) => String(error.stack)).then((body) => fetch('/result', {method: 'POST', body}))
