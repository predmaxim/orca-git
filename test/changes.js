// The Changes section in the real panel. Only the Orca host/worker boundary is faked, over a small index.
const root = '/project'
const head = 'a'.repeat(40)
const calls = []
let noRepo = false, threads = {}
let panel, listeners, holdStage = null, holdCommit = null, commitAnswer = null, blob = 0
let files = [
  { status: 'M', path: 'src/review.ts', staged: 'part', index: 'M1' },
  { status: 'M', path: 'src/ui/diff.ts', staged: 'none' },
  { status: '?', path: 'test/new.js', staged: 'none' }
]
const inIndex = () => files.filter((f) => f.index)
const list = () => ({
  head, files: structuredClone(files), total: files.length, staged: inIndex().length,
  conflicts: files.filter((f) => f.staged === 'conflict').length, stamp: JSON.stringify(inIndex().map((f) => [f.path, f.index]))
})
const put = (path) => Object.assign(files.find((f) => f.path === path), { staged: 'all', index: 'M' + ++blob })

window.bridge = () => {
  listeners = {}
  return {
    locale: 'en', on(name, fn) { listeners[name] = fn; if (name === 'workspace.changed') fn({ context: { workspaceId: root, branch: 'main', displayName: 'project' } }) },
    plugin: {
      on(name, fn) { listeners[name] = fn },
      async request(name, arg) {
        calls.push([name, arg])
        if (name === 'reveal.take') return null
        if (name === 'repo.resolve' && noRepo) return { ok: false, reason: 'No repository here' }
        if (name === 'repo.resolve') return { ok: true, repo: { root, workspaceId: root, name: 'project', head: { hash: head, branch: 'main' }, operation: null, todoOnly: false, autostashOnly: false } }
        if (name === 'repo.refs') return { head: { hash: head, branch: 'main' }, locals: [], remotes: [], tags: [], users: [], me: null }
        if (name === 'repo.watch' || name === 'changes.open') return { ok: true }
        if (name === 'log.page') return { commits: [], hasMore: false }
        if (name === 'log.selectionDepth') return 0
        if (name === 'review.mode') return { active: false }
        if (name === 'notes.list') return { notes: [] }
        if (name === 'changes.list') return list()
        if (name === 'changes.notes') return structuredClone(threads)
        if (name === 'changes.stage') {
          if (holdStage) { const wait = holdStage; holdStage = null; await wait }
          for (const f of files) {
            if (f.staged === 'conflict' || (arg.paths && !arg.paths.includes(f.path))) continue
            if (arg.on) put(f.path)
            else { f.staged = 'none'; delete f.index }
          }
          return { ok: true, message: '', changes: list() }
        }
        if (name === 'changes.commit') {
          if (commitAnswer) { const answer = commitAnswer; commitAnswer = null; return answer }
          if (arg.stamp !== list().stamp) return { ok: false, message: 'The index changed', moved: true }
          files = files.filter((f) => !f.index)
          // git has committed, and a post-commit hook still runs.
          if (holdCommit) { const wait = holdCommit; holdCommit = null; await wait }
          listeners['changes.committed']?.({ root, message: arg.message })
          return { ok: true, message: 'Committed.' }
        }
        throw Error(name)
      }
    }
  }
}

const $ = (s) => panel.contentDocument.querySelector(s)
const $$ = (s) => [...panel.contentDocument.querySelectorAll(s)]
const expect = (ok, message) => { if (!ok) throw Error(message) }
const pause = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(fn, reason) {
  const end = performance.now() + 1800
  while (!fn()) {
    if (performance.now() > end) throw Error(reason)
    await pause(16)
  }
}
function mount() {
  panel?.remove()
  panel = document.createElement('iframe')
  panel.style = 'width:380px;height:900px'
  panel.src = '/src/ui/panel.html'
  document.body.append(panel)
}
const row = (path) => $(`.ch-row[data-key="/${path}"]`)
const box = (path) => row(path)?.querySelector('input')
const all = () => $('.ch-all input')
const state = (input) => (input.indeterminate ? 'part' : input.checked ? 'on' : 'off')
const states = () => [all(), ...files.map((f) => box(f.path))].map((b) => b && state(b)).join(' ')
const button = () => $('.ch-form .btn.primary')
const [title, body] = [() => $('.ch-form input.field'), () => $('.ch-form textarea')]
const type = (el, text) => { el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })) }
const sent = (name) => calls.filter(([n]) => n === name).map(([, arg]) => arg)
const summary = () => $('.col-section[data-section="changes"] .sec-summary').textContent
const changed = () => listeners['changes.changed']({ root })
const notice = () => $('.ch-notice')

async function run() {
  noRepo = true
  mount()
  await until(() => $('.col-section[data-section="changes"]'), 'the panel starts')
  await pause(100)
  expect($('.col-section[data-section="changes"]').getBoundingClientRect().height < 60, 'without a repository the section takes no room')
  noRepo = false
  mount()
  await until(() => row('src/review.ts'), 'the list is shown')
  expect($$('.col-section').map((s) => s.dataset.section).join() === 'branches,changes,commits,files,details', 'Changes stands between Branches and Commits')
  expect(states() === 'part part off off' && summary() === '1 of 3 in the index', 'boxes: ' + states() + ', ' + summary())
  expect(row('src/ui/diff.ts').textContent === 'Mdiff.tssrc/ui' && row('test/new.js').classList.contains('st-N'), 'a row has the letter, the name and the folder: ' + row('src/ui/diff.ts').textContent)
  expect(box('src/review.ts').title.includes('Only a part'), 'a dash says what it means')

  // A click on a box moves that file only, a dash becomes a tick, and the row does not open.
  box('src/review.ts').click()
  await until(() => states() === 'part on off off', 'the dash fills')
  box('src/review.ts').click()
  await until(() => states() === 'off off off off', 'the tick goes')
  expect(!sent('changes.open').length, 'a click on a box opens nothing')
  all().click()
  await until(() => states() === 'on on on on', 'all files are in')
  expect(sent('changes.stage').at(-1).paths === null, 'all files are named by no path, so the ones past the list go too')
  all().click()
  await until(() => states() === 'off off off off', 'all files are out')
  row('src/ui/diff.ts').focus()
  row('src/ui/diff.ts').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
  await until(() => states() === 'part off on off', 'Space ticks the row')
  expect(panel.contentDocument.activeElement === row('src/ui/diff.ts'), 'the row keeps the focus')

  // The Diff tab: a click opens the file, and a step in the tab moves the mark.
  row('src/ui/diff.ts').click()
  await until(() => sent('changes.open').at(-1)?.path === 'src/ui/diff.ts' && row('src/ui/diff.ts').classList.contains('current'), 'a click opens the diff')
  listeners['diff.current']({ root, path: 'test/new.js', working: true })
  expect(row('test/new.js').classList.contains('current') && $$('.ch-row.current').length === 1, 'the mark follows the tab')
  listeners['diff.current']({ root, path: 'src/ui/diff.ts' })
  expect(!$('.ch-row.current'), 'a file of a commit takes the mark away')

  // Review notes on an uncommitted file are counted in its row.
  threads = { 'src/ui/diff.ts': 2 }
  listeners['notes.changed']({ root })
  await until(() => row('src/ui/diff.ts').querySelector('.ft-notes')?.textContent === '2', 'the row counts its threads')
  expect($$('.ch-row .ft-notes').length === 1, 'the other rows have none')

  // One button shows the files in their folders and back; its icon and name are of what a click does now.
  const changesSection = $('.col-section[data-section="changes"]')
  const folders = () => changesSection.querySelector('.sec-head .tool')
  const names = () => $$('.ch-row .name').map((el) => el.textContent).join(' ')
  const plain = names(), icon = folders().innerHTML
  expect(folders().title === 'Show folders' && plain === 'review.ts diff.ts new.js', 'without folders: ' + folders().title + ', ' + plain)
  folders().querySelector('path').dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }))
  expect(!changesSection.classList.contains('collapsed'), 'a click on the icon leaves the section open')
  expect(names() === 'src ui diff.ts review.ts test new.js' && folders().title === 'Hide folders' && folders().innerHTML !== icon, 'in folders: ' + names() + ', ' + folders().title)
  expect(!$('.ch-row .dir'), 'a file under its folder does not repeat it')
  // The tip shown is that of the innermost element with one: the name must not have a shorter one of its own.
  const tipOf = (el) => el.closest('[title]').title
  expect(tipOf(row('src/ui').querySelector('.path-own')) === 'src/ui', 'a folder says its whole path in the tip: ' + tipOf(row('src/ui').querySelector('.path-own')))
  expect(state(box('src')) === 'part' && state(box('src/ui')) === 'on' && state(box('test')) === 'off', 'a folder has the state of its files')
  row('src/ui/diff.ts').click()
  await until(() => sent('changes.open').at(-1)?.folders === true, 'the Diff tab is told of the folders')
  box('src').click()
  await until(() => state(box('src')) === 'on', 'a click on the box of a folder puts all of it in')
  expect(sent('changes.stage').at(-1).paths.join() === 'src/ui/diff.ts,src/review.ts', 'by the paths shown: ' + sent('changes.stage').at(-1).paths)
  row('src').focus()
  row('src').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
  await until(() => state(box('src')) === 'off' && row('src').getAttribute('aria-expanded') === 'true', 'Space ticks the folder and leaves it open')
  box('src/ui/diff.ts').click()
  await until(() => state(box('src')) === 'part', 'a part of the folder')
  row('src').click()
  expect(!row('src/ui/diff.ts') && !row('src/review.ts'), 'a click folds a folder')
  mount()
  await until(() => row('src'), 'a fresh frame keeps the folders')
  expect(!row('src/review.ts') && row('test/new.js'), 'and what was folded')
  listeners['diff.current']({ root, path: 'src/ui/diff.ts', working: true })
  expect(row('src/ui/diff.ts')?.classList.contains('current') && $$('.ch-row.current').length === 1, 'the file of the Diff tab opens its folders')
  $('.col-section[data-section="changes"] .sec-head .tool').click()
  expect(names() === plain, 'the list is back: ' + names())
  listeners['diff.current']({ root, path: 'src/ui/diff.ts' })

  // The form: off without a title, and its text outlives the frame.
  expect(button().disabled && button().title.includes('title'), 'no title, no commit')
  type(title(), 'Fix it')
  type(body(), '- one\n- two')
  expect(!button().disabled && $('.ch-foot').textContent === '1 file in the indexCommit', 'the count is before the button: ' + $('.ch-foot').textContent)
  mount()
  await until(() => row('src/ui/diff.ts') && title().value === 'Fix it' && body().value === '- one\n- two', 'the text is back in a fresh frame')

  // Another hand stages a file while the form has text: it is named, and Commit asks once more.
  put('test/new.js')
  changed()
  await until(() => !notice().hidden, 'the line about another hand')
  expect(notice().textContent.includes('came in: test/new.js') && states() === 'part off on on', 'it names the file: ' + notice().textContent)
  button().click()
  expect(button().textContent === 'Commit 2 files?' && !sent('changes.commit').length, 'the first press asks')
  type(title(), 'Fix it all')
  expect(button().textContent === 'Commit', 'more typing takes the question back')
  notice().querySelector('button').click()
  expect(notice().hidden, 'the line closes')
  changed()
  await pause(250)
  expect(notice().hidden, 'what the user has seen is not news')
  // The user's own tick is not another hand, even when the watcher answers before the worker does.
  let release
  holdStage = new Promise((done) => (release = done))
  box('src/review.ts').click()
  changed()
  await pause(250)
  release()
  await until(() => states() === 'on on on on', 'the tick is in')
  await pause(250)
  expect(notice().hidden, 'an own tick is no news')

  // A hook refuses: its words stand under the text, which stays.
  commitAnswer = { ok: false, message: 'lint: diff.ts\nis bad' }
  button().click()
  await until(() => $('.ch-error').textContent === 'lint: diff.ts\nis bad', 'the refusal')
  expect(title().value === 'Fix it all' && !button().disabled, 'the text stays and Commit is on again')
  // The index moves in the moment before the list follows: refused, and then the line appears.
  put('src/review.ts')
  button().click()
  await until(() => !notice().hidden && notice().textContent.includes('another version: src/review.ts'), 'the refused commit brings the line')
  notice().querySelector('button').click()
  files.push({ status: 'M', path: 'later.ts', staged: 'none' })
  title().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
  await until(() => title().value === '' && files.length === 1 && row('later.ts'), 'Ctrl+Enter commits, and the rest is listed')
  expect(sent('changes.commit').at(-1).message === 'Fix it all\n\n- one\n- two\n' && body().value === '', 'title, empty line, description: ' + sent('changes.commit').at(-1).message)
  expect($('.banner.show')?.textContent.includes('Committed.') && button().disabled, 'the banner says so')

  // While the commit runs the text is locked, and the index it empties is no other hand's.
  put('later.ts')
  changed()
  await until(() => states() === 'on on', 'the last file is in')
  type(title(), 'Slow')
  let finish
  holdCommit = new Promise((done) => (finish = done))
  button().click()
  await until(() => title().readOnly && button().disabled, 'the form waits for the commit')
  changed()
  await pause(250)
  expect(notice().hidden, 'the commit itself is no news')
  finish()
  await until(() => title().value === '' && !title().readOnly, 'the form is free again')
  // A frame made anew while the commit runs gives its text back when the commit is through; other text stays.
  for (const [typed, left] of [['Slow', ''], ['The next one', 'The next one']]) {
    files = [{ status: 'M', path: 'slow.ts', staged: 'all', index: 'M' + ++blob }]
    changed()
    await until(() => row('slow.ts'), 'a file to commit')
    type(title(), 'Slow')
    holdCommit = new Promise((done) => (finish = done))
    button().click()
    await until(() => title().readOnly, 'the commit runs')
    mount()
    await until(() => title()?.value === 'Slow', 'the text is in the fresh frame')
    type(title(), typed)
    finish()
    await until(() => title().value === left, 'after the commit the form holds: ' + title().value)
    type(title(), '')
  }
  // Two ticks that git makes one rename of.
  files = [{ status: 'A', path: 'new.ts', staged: 'all', index: 'n1' }, { status: 'D', path: 'old.ts', staged: 'none' }]
  changed()
  await until(() => row('old.ts'), 'a file moved by hand')
  type(title(), 'Move it')
  const answer = panel.contentWindow.orca.plugin.request
  panel.contentWindow.orca.plugin.request = async (name, arg) => {
    if (name === 'changes.stage') files = [{ status: 'R', path: 'new.ts', oldPath: 'old.ts', staged: 'all', index: 'n1' }]
    return name === 'changes.stage' ? { ok: true, message: '', changes: list() } : answer(name, arg)
  }
  box('old.ts').click()
  await until(() => !row('old.ts') && states() === 'on on', 'the two are one row')
  changed()
  await pause(250)
  expect(notice().hidden, 'an own rename is no news: ' + notice().textContent)
  panel.contentWindow.orca.plugin.request = answer
  type(title(), '')
  // A new worker: what an agent did while none ran is read.
  files = [{ status: 'M', path: 'idle.ts', staged: 'none' }]
  listeners['worker.started']({})
  await until(() => row('idle.ts'), 'a new worker asks for the list')

  // A conflict has no box and holds the commit; no changes, no form.
  files = [{ status: 'U', path: 'both.ts', staged: 'conflict' }, { status: 'M', path: 'a.ts', staged: 'all', index: 'M' }]
  changed()
  await until(() => row('both.ts') && !box('both.ts') && state(all()) === 'on', 'a conflict has no box')
  type(title(), 'x')
  expect(button().disabled && button().title.includes('conflicts'), 'a conflict holds the commit')
  type(title(), '')
  files = []
  changed()
  await until(() => $('.sec-body.changes').textContent.includes('No uncommitted changes.') && $('.ch-form').hidden, 'nothing to commit')
  const height = (id) => $(`.col-section[data-section="${id}"]`).getBoundingClientRect().height
  expect(height('changes') < 90 && height('commits') > height('changes') * 2, 'an empty section leaves its height to the others: ' + height('changes'))

  // The one open section fills the column, however small its share of the height was dragged: the folded one under it stands at the bottom.
  localStorage.setItem('git-log.prefs.panel', JSON.stringify({ sections: { collapsed: { branches: true, changes: true, commits: true, details: true }, weights: { files: 0.4 } } }))
  mount()
  await until(() => $('.col-section[data-section="details"]'), 'the panel starts')
  await pause(100)
  const bottom = $('.col-section[data-section="details"]').getBoundingClientRect().bottom
  expect(Math.abs(bottom - 900) < 2, 'the last section ends at ' + bottom)
  // Also when the only open one is Changes without a change, which is one line tall next to others.
  files = []
  localStorage.setItem('git-log.prefs.panel', JSON.stringify({ sections: { collapsed: { branches: true, commits: true, files: true, details: true } } }))
  mount()
  await until(() => $('.sec-body.changes')?.textContent.includes('No uncommitted changes.'), 'the empty section is open')
  expect(Math.abs($('.col-section[data-section="details"]').getBoundingClientRect().bottom - 900) < 2, 'with nothing but empty Changes open the last section ends at ' + $('.col-section[data-section="details"]').getBoundingClientRect().bottom)
  // As in Orca, the hand over what is pressed and the arrow over a disabled button.
  const pressed = $$('button, select, input[type=checkbox], .sec-head').filter((b) => b.offsetParent)
  const wrong = pressed.filter((b) => getComputedStyle(b).cursor !== (b.disabled ? 'default' : 'pointer'))
  expect(pressed.length > 10 && !wrong.length, pressed.length + ' pressed, a wrong cursor over: ' + wrong.map((b) => b.outerHTML.slice(0, 90)))
  // Every section folds, the last open one too: the headers then stand together at the top, also in a fresh frame. One opened
  // pushes the folded ones under it to the bottom.
  const sec = (id) => $(`.col-section[data-section="${id}"]`)
  const foldedAll = () => $$('.col-section').every((s) => s.classList.contains('collapsed'))
  const packed = () => $$('.col-section').every((s, i, all) => !i || Math.abs(s.getBoundingClientRect().top - all[i - 1].getBoundingClientRect().bottom) < 2)
  sec('changes').querySelector('.sec-toggle').click()
  expect(foldedAll() && packed() && sec('details').getBoundingClientRect().bottom < 300, 'all sections are folded at the top: ' + sec('details').getBoundingClientRect().bottom)
  mount()
  await until(() => sec('details'), 'a fresh frame')
  await pause(100)
  expect(foldedAll(), 'and stay folded')
  for (const id of ['branches', 'files']) {
    sec(id).querySelector('.sec-toggle').click()
    expect(Math.abs(sec('details').getBoundingClientRect().bottom - 900) < 2 && packed(), `with ${id} open the folded ones under it stand at the bottom`)
    sec(id).querySelector('.sec-toggle').click()
  }
  // The sections' digits go down the column.
  const press = (n) => panel.contentDocument.body.dispatchEvent(new KeyboardEvent('keydown', { key: String(n), code: 'Digit' + n, bubbles: true, cancelable: true }))
  for (const [i, id] of ['branches', 'changes', 'commits', 'files', 'details'].entries()) {
    press(i + 1)
    expect($('.current-area')?.dataset.section === id, `${i + 1} goes to ${$('.current-area')?.dataset.section}`)
  }
  localStorage.removeItem('git-log.prefs.panel')
  mount()
  await until(() => $('.col-section[data-section="changes"] .sec-toggle'), 'the panel is back')

  // Folded, the section asks git nothing; opened, it reads what it missed.
  $('.col-section[data-section="changes"] .sec-toggle').click()
  const asked = sent('changes.list').length
  files = [{ status: 'M', path: 'b.ts', staged: 'none' }]
  changed()
  await pause(250)
  expect(sent('changes.list').length === asked, 'a folded section reads nothing')
  $('.col-section[data-section="changes"] .sec-toggle').click()
  await until(() => row('b.ts'), 'an opened section reads the list')
}
run().then(() => 'ok', (error) => String(error.stack)).then((body) => fetch('/result', { method: 'POST', body }))
