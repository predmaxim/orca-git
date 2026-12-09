// Review views of one commit or a run, picked in the Commits section. Only the Orca host/worker boundary is faked.
const root = '/project'
// Distinct in their first 8 characters, as the short hashes the panel shows.
const hash = (n) => n.toString(16).padStart(2, '0').repeat(20)
const short = (h) => h.slice(0, 8)
const commit = (n, parents, subject = 'commit ' + n) => ({ hash: hash(n), parents: parents.map(hash), author: 'A', committer: 'A', authorTime: 1, commitTime: 1, email: 'a@e', refs: [], subject })
// Newest first. 6 is a branch commit without parents; 10 and 11 are the base below the branch.
const log = [commit(1, [2]), commit(2, [3]), commit(3, [4]), commit(4, [5]), commit(5, [6]), commit(6, []), commit(10, [11]), commit(11, [])]
const branch = log.slice(0, 6).map((c) => c.hash)
// Commits in the graph a log filter keeps out of the rows, and HEAD's first parents as the worker lists them (null: not sent).
const hidden = []
let chain = null
const reviewing = new Set([root])
const calls = []
let reveal = null, holdView = null, holdWhole = null, holdTake = null, holdResolve = null, failLeave = false, refuse = false, panel, listeners
const repo = () => ({ root, workspaceId: root, name: 'project', head: { hash: branch[0], branch: 'feature' }, operation: null, todoOnly: false, autostashOnly: false })
const wholeBranch = () => ({ branch: 'feature', base: 'origin/main', from: hash(10), head: branch[0], hashes: [...branch], ...(chain ? { chain: [...chain] } : {}), files: [{ path: 'src/all.ts', status: 'M', from: hash(10), to: branch[0] }] })
/** rev-list to ^from over first parents; null when `from` is not an ancestor of `to`, which the worker refuses. */
function between({ from, to }) {
  const hashes = []
  const graph = [...log, ...hidden]
  for (let c = graph.find((r) => r.hash === to); c; c = graph.find((r) => r.hash === c.parents[0])) {
    if (c.hash === from) return hashes
    hashes.push(c.hash)
  }
  return null
}

window.bridge = () => {
  listeners = {}
  return {
    locale: 'en', on(name, fn) { listeners[name] = fn; if (name === 'workspace.changed') fn({ context: { workspaceId: root, branch: 'feature', displayName: 'project' } }) },
    plugin: {
      on(name, fn) { listeners[name] = fn },
      async request(name, arg) {
        calls.push([name, arg])
        if (name === 'reveal.take') {
          if (holdTake) { const wait = holdTake; holdTake = null; await wait }
          const target = reveal; reveal = null; return target
        }
        if (name === 'repo.resolve') {
          if (holdResolve) { const wait = holdResolve; holdResolve = null; await wait }
          return { ok: true, repo: repo() }
        }
        if (name === 'repo.refs') return { head: repo().head, locals: [{ name: 'feature', full: 'refs/heads/feature', hash: branch[0] }], remotes: [], tags: [], users: [], me: null }
        if (name === 'repo.watch') return { ok: true }
        if (name === 'log.page') return { commits: log.slice(arg.skip, arg.skip + (arg.limit ?? 48)), hasMore: false }
        if (name === 'log.selectionDepth') return arg.skip
        if (name === 'review.mode' && arg.active === false && failLeave) { failLeave = false; throw Error('the worker restarted') }
        if (name === 'review.mode') {
          if (arg.active === true) reviewing.add(arg.root)
          if (arg.active === false) reviewing.delete(arg.root)
          return { active: reviewing.has(arg.root) }
        }
        if (name === 'review.snapshot') {
          if (!arg.view && holdWhole) { const wait = holdWhole; holdWhole = null; await wait }
          if (!arg.view) return wholeBranch()
          if (holdView) { const wait = holdView; holdView = null; await wait }
          const hashes = between(arg.view)
          if (!branch.includes(arg.view.to) || !hashes) return { ...wholeBranch(), gone: true }
          const subject = hashes.length === 1 ? { subject: [...log, ...hidden].find((c) => c.hash === arg.view.to).subject } : {}
          return { ...wholeBranch(), files: [{ path: 'src/view-' + short(arg.view.to) + '.ts', status: 'M', from: arg.view.from, to: arg.view.to }], view: { from: arg.view.from, to: arg.view.to, hashes, ...subject } }
        }
        // The worker refuses a refresh named for a HEAD the branch has left.
        if (name === 'review.diffRefresh' && refuse && arg.view) { refuse = false; return { ok: false, reason: 'The branch changed' } }
        if (name === 'review.diffRefresh' || name === 'review.diffOpen') return { ok: true }
        if (name === 'notes.review') return { notes: [], legacy: [] }
        if (name === 'drafts.paths') return []
        if (name === 'notes.list') return { notes: [] }
        if (name === 'selection.files') return [{ path: 'a.ts', status: 'A', from: null, to: arg.hashes[0] }]
        if (name === 'commit.details') {
          const c = log.find((r) => r.hash === arg.hash)
          return { hash: arg.hash, author: 'A', email: 'a@e', authorTime: 1, committer: 'A', committerEmail: 'a@e', commitTime: 1, parents: c.parents, branches: [], message: c.subject }
        }
        throw Error(name)
      }
    }
  }
}

const $ = (s) => panel.contentDocument.querySelector(s)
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
  panel.style = 'width:800px;height:900px'
  panel.src = '/src/ui/panel.html'
  document.body.append(panel)
}
const at = (h) => log.findIndex((c) => c.hash === h)
const row = (h) => $(`.row[data-index="${at(h)}"]`)
const mouse = (h, keys = {}) => row(h).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, ...keys }))
const key = (type, name, repeat = false) => $('.viewport').dispatchEvent(new KeyboardEvent(type, { key: name, repeat, bubbles: true }))
const file = (path) => $(`.file[data-key="${path}"]`)
const viewFile = (h) => file('src/view-' + short(h) + '.ts')
const toggle = () => $('.toolbar button[aria-label="Review"]')
const summary = () => $('.col-section[data-section="files"] .sec-summary').textContent
const wholeButton = () => $('.col-section[data-section="files"] .sec-head button[aria-label="Whole branch"]')
const newCommits = () => $('.col-section[data-section="files"] .review-new')
const views = () => calls.filter(([name, input]) => name === 'review.snapshot' && input.view).map(([, input]) => input.view)
const refreshes = () => calls.filter(([name]) => name === 'review.diffRefresh').map(([, input]) => input)
const isView = (view, from, to) => view?.from === hash(from) && view?.to === hash(to)
const open = (id) => { if ($(`.col-section[data-section="${id}"]`).classList.contains('collapsed')) $(`.col-section[data-section="${id}"] .sec-toggle`).click() }

async function run() {
  mount()
  await until(() => file('src/all.ts') && toggle()?.getAttribute('aria-pressed') === 'true', 'review opens on the whole branch')
  expect(wholeButton()?.hidden && !newCommits()?.classList.contains('show'), 'the whole branch has no Whole branch button and no banner')
  open('commits'); open('details')
  await until(() => row(hash(11)), 'the branch and its base are listed')

  // 1. A click on a branch commit shows it, from its first parent.
  mouse(hash(2))
  // Rows redraw on the next animation frame.
  await until(() => viewFile(hash(2)) && row(hash(2))?.classList.contains('selected'), 'a click shows and selects the commit')
  expect(isView(views().at(-1), 3, 2), 'the view runs from the first parent to the commit')
  expect(summary().includes(`${short(hash(2))} «commit 2»`), 'Files names the commit: ' + summary())
  expect(!wholeButton().hidden, 'Whole branch is offered in a view')
  // A narrow panel: the caption ellipsizes and never runs over the section's title.
  panel.style.width = '300px'
  await pause(100)
  const filesHead = (s) => $(`.col-section[data-section="files"] .sec-head ${s}`).getBoundingClientRect()
  expect(filesHead('.sec-title').right <= filesHead('.sec-summary').left && filesHead('.sec-summary').width > 0, 'the Files caption stays clear of its title')
  panel.style.width = '800px'
  await pause(100)
  expect(row(hash(2)).classList.contains('in-review') && row(hash(2)).getAttribute('aria-selected') === 'true', 'the commit of the view is selected and keeps its bar')
  expect(!row(hash(1)).classList.contains('selected') && row(hash(1)).classList.contains('in-review'), 'another branch commit keeps the bar only')
  expect(!row(hash(10))?.classList.contains('in-review'), 'a commit below the branch has no bar')
  expect(getComputedStyle(row(hash(1)), '::before').width === '2px' && getComputedStyle(row(hash(1))).paddingLeft === '7px', 'the mark has a column of its own before the graph')
  expect($('.col-section[data-section="commits"] .sec-summary').textContent === '6 in review', 'Commits counts the review, not a selection: ' + $('.col-section[data-section="commits"] .sec-summary').textContent)

  // 2. Shift-click takes a run; Ctrl-click acts as a click.
  mouse(hash(3), { shiftKey: true })
  await until(() => isView(views().at(-1), 4, 2) && summary().includes(`${short(hash(3))}…${short(hash(2))} · 2 commits`), 'shift-click shows a run')
  await until(() => row(hash(3))?.classList.contains('selected') && row(hash(2))?.classList.contains('selected'), 'both commits of the run are selected')
  mouse(hash(1), { ctrlKey: true })
  await until(() => isView(views().at(-1), 2, 1) && viewFile(hash(1)), 'ctrl-click shows one commit')

  // 3. A base commit is described, not reviewed. A refresh (the frame got focus) may ask for the same view again.
  let count = views().length
  mouse(hash(10))
  await until(() => $('.sec-body.details')?.textContent.includes('commit 10'), 'the details show the base commit')
  await pause(100)
  expect(views().slice(count).every((view) => isView(view, 2, 1)) && viewFile(hash(1)), 'a base commit keeps the view')

  // 4. A held arrow loads one view, when the key comes up; a late answer of the view it passed is dropped.
  mouse(hash(1))
  await until(() => views().length > count, 'click before the arrows')
  count = views().length
  let release
  holdView = new Promise((done) => { release = done })
  key('keydown', 'ArrowDown')
  await until(() => views().slice(count).some((view) => isView(view, 3, 2)) && !holdView, 'a single press loads its view')
  // A focus refresh may ask again for the view before the press or after it; any other is a commit the held key passed.
  const passed = () => views().slice(count).filter((view) => !isView(view, 2, 1) && !isView(view, 3, 2))
  for (let i = 0; i < 3; i++) key('keydown', 'ArrowDown', true)
  await pause(100)
  expect(!passed().length, 'a held arrow loads no view while held')
  key('keyup', 'ArrowDown')
  await until(() => passed().length && viewFile(hash(5)), 'the commit the arrow stopped on loads')
  expect(passed().every((view) => isView(view, 6, 5)), 'only the view of the last commit reached loads')
  release()
  await pause(100)
  expect(viewFile(hash(5)) && summary().includes(short(hash(5))), 'a late answer of a passed view must not replace the new one')

  // 5. A row without parents keeps the view.
  count = views().length
  mouse(hash(6))
  await pause(100)
  expect(views().slice(count).every((view) => isView(view, 6, 5)) && viewFile(hash(5)) && !$('.banner.show.error'), 'a commit without parents must not change the view')

  // 6. A new HEAD keeps the view and offers the new commit.
  const refreshCount = refreshes().length
  log.unshift(commit(20, [1], 'Refactor'))
  branch.unshift(hash(20))
  listeners['repo.changed']({ root })
  await until(() => newCommits()?.classList.contains('show'), 'a new commit shows the banner')
  expect(newCommits().textContent.includes(`New commit ${short(hash(20))} «Refactor»`), 'the banner names the new commit: ' + newCommits().textContent)
  expect(refreshes().length === refreshCount && viewFile(hash(5)), 'a new HEAD must not move the view or rebuild the tab')
  // A click on the commit already viewed keeps its view and the banner.
  mouse(hash(5))
  await pause(100)
  expect(newCommits().classList.contains('show') && viewFile(hash(5)), 're-clicking the viewed commit must keep the banner')
  ;[...newCommits().querySelectorAll('button')].find((b) => b.textContent === 'Show').click()
  await until(() => viewFile(hash(20)), 'Show opens the new commits')
  expect(isView(views().at(-1), 1, 20) && !newCommits().classList.contains('show'), 'Show runs from the old HEAD to the new one')
  expect(refreshes().at(-1)?.view?.to === hash(20), 'the tab follows the picked view')
  // The agent committed before the tab took the picked view: the next HEAD sends the view again.
  refuse = true
  mouse(hash(2))
  await until(() => viewFile(hash(2)) && !refuse, 'the tab refuses the picked view')
  count = refreshes().length
  log.unshift(commit(21, [20], 'Rename'))
  branch.unshift(hash(21))
  listeners['repo.changed']({ root })
  await until(() => refreshes().slice(count).some((input) => isView(input.view, 3, 2)), 'a view the tab refused must be sent again on the next HEAD')
  // The agent amends the HEAD the view was picked on: Show opens the amended commit, from its first parent.
  mouse(hash(3))
  await until(() => viewFile(hash(3)), 'a view before the amend')
  log[at(hash(21))] = commit(22, [20], 'Rename again')
  branch[0] = hash(22)
  listeners['repo.changed']({ root })
  await until(() => newCommits()?.textContent.includes(`New commit ${short(hash(22))} «Rename again»`), 'an amended HEAD shows the banner')
  ;[...newCommits().querySelectorAll('button')].find((b) => b.textContent === 'Show').click()
  await until(() => viewFile(hash(22)), 'Show opens the amended commit')
  expect(isView(views().at(-1), 20, 22) && !$('.banner.show')?.textContent.includes('no longer in the branch'), 'Show runs from the first parent of the oldest new commit')
  // The agent merges a side branch with its own commit: Show opens the merge from the old HEAD, not from the side commit's parent.
  mouse(hash(3))
  await until(() => viewFile(hash(3)), 'a view before the merge')
  log.unshift(commit(24, [22, 23], 'Merge side'), commit(23, [4], 'Side work'))
  branch.unshift(hash(24))
  // rev-list lists by date: the side commit can come last, after the old HEAD.
  branch.push(hash(23))
  listeners['repo.changed']({ root })
  await until(() => newCommits()?.textContent.includes('New commits: 2'), 'a merge shows the banner')
  ;[...newCommits().querySelectorAll('button')].find((b) => b.textContent === 'Show').click()
  await until(() => viewFile(hash(24)), 'Show opens the merge')
  expect(isView(views().at(-1), 22, 24), 'Show runs along first parents from HEAD: ' + JSON.stringify(views().at(-1)))

  // 7. Esc and Whole branch go back to the whole branch.
  $('.viewport').focus()
  key('keydown', 'Escape')
  await until(() => file('src/all.ts') && wholeButton().hidden, 'Esc shows the whole branch')
  expect(calls.findLast(([name]) => name === 'review.snapshot')[1].view === undefined && refreshes().at(-1).view === null, 'Esc asks for the whole branch')
  await until(() => !$('.row.selected') && $('.row.in-review'), 'the whole branch selects nothing and keeps the bars')
  mouse(hash(2))
  await until(() => viewFile(hash(2)), 'a view again')
  wholeButton().click()
  await until(() => file('src/all.ts') && wholeButton().hidden && refreshes().at(-1).view === null, 'Whole branch shows the whole branch')

  // 8. A view whose commit left the branch comes back as the whole branch.
  mouse(hash(2))
  await until(() => viewFile(hash(2)), 'a view to amend')
  log[at(hash(2))] = commit(30, [3], 'commit 2 amended')
  branch[branch.indexOf(hash(2))] = hash(30)
  log[at(hash(1))].parents = [hash(30)]
  listeners['repo.changed']({ root })
  await until(() => file('src/all.ts') && wholeButton().hidden, 'a gone view shows the whole branch')
  expect($('.banner.show')?.textContent.includes(`Commit ${short(hash(2))} is no longer in the branch: showing the whole branch`), 'the banner says the commit left')

  // 9. The tab opened a thread in the whole branch: the panel leaves its view, the tab is left alone.
  mouse(hash(3))
  await until(() => viewFile(hash(3)), 'a view the tab leaves')
  const before = refreshes().length
  listeners['review.view']({ root, view: null })
  await until(() => file('src/all.ts') && wholeButton().hidden, 'review.view shows the whole branch')
  await pause(100)
  expect(refreshes().length === before, 'review.view must leave the tab to the worker')

  // 10. A new frame restores the view.
  mouse(hash(4))
  await until(() => viewFile(hash(4)), 'a view to restore')
  count = views().length
  mount()
  await until(() => viewFile(hash(4)) && views().length > count, 'a new frame restores the view')
  expect(isView(views().at(-1), 5, 4) && !wholeButton().hidden, 'the restored view is the same')

  // 11. Workflow shows a branch commit in its view while review is on; a commit outside the branch opens the journal.
  // A refresh that overtakes the revealed view in a fresh frame still sends the view to the Diff tab.
  reveal = { repo: repo(), hash: hash(5), parent: hash(6) }
  let releaseView
  holdView = new Promise((done) => { releaseView = done })
  count = refreshes().length
  mount()
  await until(() => !holdView, 'the revealed view is held')
  const asked = views().length
  listeners['repo.changed']({ root })
  await until(() => views().length > asked && viewFile(hash(5)), 'a refresh loads the revealed view first')
  releaseView()
  await until(() => refreshes().slice(count).some((input) => isView(input.view, 6, 5)), 'an overtaken pick must still reach the Diff tab')
  reveal = { repo: repo(), hash: hash(3), parent: hash(4) }
  count = refreshes().length
  mount()
  await until(() => viewFile(hash(3)) && row(hash(3))?.classList.contains('cursor'), 'Workflow opens the commit in its view')
  expect(toggle().getAttribute('aria-pressed') === 'true' && isView(views().at(-1), 4, 3), 'review stays on with the view of the commit')
  // A fresh frame had no snapshot before the view: the open Diff tab still has to show the commit.
  await until(() => refreshes().slice(count).some((input) => isView(input.view, 4, 3)), 'the Diff tab shows the revealed commit')
  expect(!$('.col-section[data-section="commits"]').classList.contains('collapsed'), 'Commits open for the revealed commit')
  reveal = { repo: repo(), hash: hash(10), parent: hash(11) }
  mount()
  await until(() => toggle()?.getAttribute('aria-pressed') === 'false' && row(hash(10))?.classList.contains('selected') && file('a.ts'), 'a commit outside the branch opens in the journal')
  expect(!reviewing.has(root), 'review is off for a commit outside the branch')

  // 12. Show with the agent's commits hidden from the log, and a base moved back.
  reviewing.add(root)
  mount()
  await until(() => toggle()?.getAttribute('aria-pressed') === 'true' && $('.col-section[data-section="files"] .file'), 'review again in a fresh frame')
  if ($('.col-section[data-section="commits"]').classList.contains('collapsed')) $('.col-section[data-section="commits"] .sec-head').click()
  await until(() => row(hash(3))?.textContent.includes('commit 3'), 'the log rows')
  // A log filter hides the agent's amend: the worker's first-parent chain still says where the new commits start.
  mouse(hash(3))
  await until(() => viewFile(hash(3)), 'a view before the hidden amend')
  hidden.push(commit(25, [22, 23], 'Merge side again'))
  branch[0] = hash(25)
  chain = [hash(25), hash(22), hash(20), hash(1), hash(2), hash(3), hash(4), hash(5), hash(6)]
  listeners['repo.changed']({ root })
  await until(() => newCommits()?.classList.contains('show'), 'a hidden amend shows the banner')
  ;[...newCommits().querySelectorAll('button')].find((b) => b.textContent === 'Show').click()
  await until(() => viewFile(hash(25)), 'Show opens the hidden commit')
  expect(isView(views().at(-1), 22, 25) && !$('.banner.show')?.textContent.includes('no longer in the branch'), 'Show starts on the chain, not at the old HEAD: ' + JSON.stringify(views().at(-1)))
  // The base moved back: old commits join the branch below it, HEAD is not new, and nothing is offered.
  mouse(hash(3))
  await until(() => viewFile(hash(3)), 'a view before the base moved')
  branch.push(hash(10))
  count = calls.length
  listeners['repo.changed']({ root })
  await until(() => calls.slice(count).some(([name]) => name === 'review.snapshot'), 'the moved base is read')
  await pause(100)
  expect(!newCommits().classList.contains('show'), 'commits below the branch are not new commits')
  branch.pop()
  // The agent rebuilt the first-parent line from the base and merged the old line in: no commit on HEAD's chain was there
  // when the view was picked, so Show runs from the base.
  hidden.push(commit(27, [29, 25], 'Merge the old line'), commit(29, [28], 'Rebuilt 2'), commit(28, [10], 'Rebuilt 1'))
  branch.unshift(hash(27), hash(29), hash(28))
  chain = [hash(27), hash(29), hash(28)]
  listeners['repo.changed']({ root })
  await until(() => newCommits()?.textContent.includes('New commits: 3'), 'the rebuilt line shows the banner')
  ;[...newCommits().querySelectorAll('button')].find((b) => b.textContent === 'Show').click()
  await until(() => viewFile(hash(27)), 'Show opens the rebuilt line')
  expect(isView(views().at(-1), 10, 27), 'Show runs from the base when the chain has nothing the view had: ' + JSON.stringify(views().at(-1)))
  branch.splice(0, 3)
  hidden.splice(-3)
  chain = null
  // Back to the merge as HEAD for the steps below.
  hidden.pop()
  branch[0] = hash(24)
  listeners['repo.changed']({ root })
  await pause(150)

  // 13. A focus overtakes a reveal.
  // A focus while the reveal waits for the branch starts the panel again: that start shows the commit the first one took.
  reveal = { repo: repo(), hash: hash(4), parent: hash(5) }
  let releaseWhole
  holdWhole = new Promise((done) => { releaseWhole = done })
  mount()
  await until(() => !holdWhole, 'the reveal waits for the branch')
  panel.contentWindow.dispatchEvent(new Event('focus'))
  await until(() => viewFile(hash(4)), 'a start the focus made shows the revealed commit')
  releaseWhole()
  await pause(100)
  expect(isView(views().at(-1), 5, 4) && toggle().getAttribute('aria-pressed') === 'true', 'the overtaken reveal is not lost')

  // 14. A pick back to the shown view before the other one answered settles the tab at once; a later HEAD leaves it alone.
  await until(() => refreshes().some((input) => isView(input.view, 5, 4)) && row(hash(5))?.textContent.includes('commit 5'), 'the tab has the revealed view')
  let releasePick
  holdView = new Promise((done) => { releasePick = done })
  mouse(hash(5))
  await until(() => !holdView, 'the other pick waits')
  count = refreshes().length
  mouse(hash(4))
  await until(() => refreshes().slice(count).some((input) => isView(input.view, 5, 4)), 'a pick back to the shown view is sent to the tab')
  releasePick()
  await pause(100)
  count = refreshes().length
  log.unshift(commit(26, [24], 'Late'))
  branch.unshift(hash(26))
  listeners['repo.changed']({ root })
  await until(() => newCommits()?.classList.contains('show'), 'a later HEAD shows the banner')
  expect(refreshes().length === count, 'a settled tab must not be refreshed by a later HEAD')

  // 15. The starts that run while a commit is being taken share that take; the last lets it go, so a later start asks anew.
  const takes = () => calls.filter(([name]) => name === 'reveal.take').length
  const another = (name) => listeners['workspace.changed']({ context: { workspaceId: root, branch: 'feature', displayName: name } })
  reveal = { repo: repo(), hash: hash(5), parent: hash(6) }
  let releaseTake
  holdTake = new Promise((done) => { releaseTake = done })
  let taken = takes()
  mount()
  await until(() => takes() > taken && !holdTake, 'the take waits')
  panel.contentWindow.dispatchEvent(new Event('focus'))
  await pause(50)
  releaseTake()
  await until(() => viewFile(hash(5)), 'the shared take shows the commit')
  expect(takes() === taken + 1, 'two starts asked once')
  taken = takes()
  count = calls.length
  another('elsewhere')
  await until(() => takes() > taken && calls.slice(count).some(([name]) => name === 'log.page'), 'a later start asks anew')
  await pause(100)
  // A failed start lets the take go too: the next start asks again and finds the repository.
  reveal = { repo: repo(), hash: hash(10), parent: hash(11) }
  failLeave = true
  taken = takes()
  another('again')
  await until(() => takes() > taken && !failLeave, 'the reveal fails')
  taken = takes()
  count = calls.length
  another('once more')
  await until(() => takes() > taken && calls.slice(count).some(([name]) => name === 'repo.resolve'), 'the next start recovers')
  await pause(100)
  // A start that took nothing lets the take go at once: a start while it still resolves asks for what came meanwhile.
  let releaseResolve
  holdResolve = new Promise((done) => { releaseResolve = done })
  taken = takes()
  another('nothing yet')
  await until(() => takes() > taken && !holdResolve, 'the first start resolves the workspace')
  reveal = { repo: repo(), hash: hash(5), parent: hash(6) }
  taken = takes()
  another('a commit now')
  await until(() => takes() > taken, 'the second start asks again')
  releaseResolve()
  await until(() => viewFile(hash(5)), 'the commit asked for meanwhile is shown')
}
run().then(() => 'ok', (error) => String(error.stack)).then((body) => fetch('/result', { method: 'POST', body }))
