// Only the Orca host/worker boundary is faked. Clicks, file trees, log pages and frame reloads use the actual panel.
const a = '/project', b = '/worktrees/project'
const reviewing = new Set()
let tip = 1, reviewOpened
let shift = 0, reveal = null, count = 70, pageRequests = 0
let root = a, branches = ['main', 'topic'], openCount = 0, panel, listeners, holdFiles, holdPage
const hash = (n) => n.toString(16).padStart(40, '0')
const topic = 'refs/heads/topic'
const longSubject = 'Keep commit titles readable when the Git Log sidebar gets narrower'
const unbrokenSubject = 'VeryLongCommitSubjectWithoutAnySpaces'.repeat(4)
const subjectAt = (index) => [longSubject, unbrokenSubject][index] ?? 'commit ' + index
const detailsMessage = 'Show the changed paths in the sidebar.\n\n  Preserve indented examples.'
const repo = (root) => ({ root, workspaceId: root, name: 'project', head: { hash: hash(0), branch: 'main' }, operation: null, todoOnly: false, autostashOnly: false })
const context = () => ({ context: { workspaceId: root, branch: 'main', displayName: 'project' } })

window.bridge = () => {
  listeners = {}
  return {
    locale: 'en', on(name, fn) { listeners[name] = fn; if (name === 'workspace.changed') fn(context()) },
    plugin: {
      on(name, fn) { listeners[name] = fn },
      async request(name, arg) {
        if (name === 'reveal.take') { const target = reveal; reveal = null; return target }
        if (name === 'repo.resolve') return { ok: true, repo: repo(arg.root || root) }
        if (name === 'repo.refs') return { head: repo(arg.root).head, locals: branches.map((name) => ({ name, full: 'refs/heads/' + name, hash: hash(0) })), remotes: [], tags: [], users: [], me: null }
        if (name === 'log.selectionDepth') return arg.hashes.reduce((depth, h) => {
          const i = Number.parseInt(h, 16) + shift
          return i < count + shift ? Math.max(depth, i + 1) : depth
        }, arg.skip)
        if (name === 'log.page') {
          pageRequests++
          if (holdPage) { const wait = holdPage; holdPage = null; await wait }
          if (arg.filter.branches?.includes(topic) && !branches.includes('topic')) throw Error('missing ref')
          const total = arg.filter.text ? 1 : count + shift
          const length = Math.min(arg.limit ?? 48, total - arg.skip)
          const commits = Array.from({ length }, (_, i) => ({ hash: hash(arg.skip + i < shift ? 9000 : arg.skip + i - shift), parents: [], author: 'A', committer: 'A', authorTime: 1, commitTime: 1, email: 'a@e', refs: [], subject: subjectAt(arg.skip + i) }))
          return { commits, hasMore: arg.skip + length < total }
        }
        if (name === 'review.mode') {
          if (arg.active === true) reviewing.add(arg.root)
          if (arg.active === false) reviewing.delete(arg.root)
          return { active: reviewing.has(arg.root) }
        }
        if (name === 'review.snapshot') return {
          branch: 'main', base: 'origin/main', from: hash(0), head: hash(tip), hashes: [hash(0), hash(tip)],
          files: ['src/one.ts', 'src/tip' + tip + '.ts'].map((path) => ({ path, status: 'M', from: hash(0), to: hash(tip) }))
        }
        if (name === 'review.diffOpen') { reviewOpened = arg.path; return { ok: true } }
        if (name === 'review.diffRefresh') return { ok: true }
        if (name === 'notes.review') {
          const note = { id: 'review-note', path: 'src/one.ts', reviewPath: 'src/one.ts', side: 'new', start: { line: 1, col: 0 },
            end: { line: 1, col: 1 }, rev: hash(1), messages: [{ id: 'msg', author: 'user', at: 1, body: 'check this file' }] }
          return { notes: [note, ...Array.from({ length: 55 }, (_, i) => ({ ...note, id: 'note-' + i })), { ...note, id: 'outdated', outdated: true, reviewPath: undefined }], legacy: [] }
        }
        if (name === 'drafts.paths') return ['src/one.ts']
        if (name === 'selection.files') {
          if (holdFiles) { const wait = holdFiles; holdFiles = null; await wait }
          return ['a.ts', ...Array.from({ length: 60 }, (_, i) => 'src/a' + i + '.ts'), 'src/chosen.ts'].map((path) => ({ path, status: 'A', from: null, to: arg.hashes[0] }))
        }
        if (name === 'commit.details') {
          const index = Number.parseInt(arg.hash, 16)
          const hasBody = index === 54
          return {
            hash: arg.hash, author: 'A', email: 'a@e', authorTime: 1,
            committer: hasBody ? 'B' : 'A', committerEmail: hasBody ? 'b@e' : 'a@e', commitTime: hasBody ? 2 : 1,
            parents: hasBody ? [hash(53), hash(52)] : [], branches: hasBody ? ['main', 'topic'] : [],
            message: hasBody ? `${subjectAt(index + shift)}\n\n${detailsMessage}` : subjectAt(index + shift)
          }
        }
        if (name === 'diff.open') { openCount++; return { ok: true } }
        if (name === 'notes.list') return { notes: [] }
        if (name === 'repo.watch') return { ok: true }
        throw Error(name)
      }
    }
  }
}

const $ = (s) => panel.contentDocument.querySelector(s)
const commitSearch = (s) => $(`[data-section="commits"] .search ${s}`)
const fileSearch = (s) => $(`[data-section="files"] .search ${s}`)
const key = (el, key, code, shiftKey) => el.dispatchEvent(new KeyboardEvent('keydown', { key, code, shiftKey, bubbles: true }))
const expect = (ok, message) => { if (!ok) throw Error(message) }
async function until(fn, reason) {
  const end = performance.now() + 1800
  while (!fn()) {
    if (performance.now() > end) throw Error(reason)
    await new Promise((done) => setTimeout(done, 16))
  }
}
function mount() {
  panel?.remove()
  panel = document.createElement('iframe')
  panel.style = 'width:800px;height:650px'
  panel.src = '/src/ui/panel.html'
  document.body.append(panel)
}
const switchTo = (next) => { root = next; listeners['workspace.changed'](context()) }
const branchIs = (name) => $('.node-row.filtered')?.dataset.key === name
const selected = () => [...panel.contentDocument.querySelectorAll('.row.selected')].map((n) => n.dataset.index).join(',')
const mouse = (n, ctrlKey = false) => $(`.row[data-index="${n}"]`).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, ctrlKey }))
const file = (path) => $(`.file[data-key="${path}"]`)
const restore = () => branchIs(topic) && selected() === '54,56' && file('src/chosen.ts')?.classList.contains('current')
async function run() {
  mount()
  await until(() => branchIs('HEAD') && $('.row'), 'first opening on HEAD')
  const doc = panel.contentDocument
  await doc.fonts.ready
  expect(doc.defaultView.getComputedStyle($('.row .text')).fontFamily.startsWith('Inter'), 'commit titles use the WebStorm UI font')
  expect([...doc.fonts].some((font) => font.family === 'Inter' && font.status === 'loaded'), 'the bundled Inter font loads')
  panel.style.width = '320px'
  await until(() => $('.row.two'), 'narrow commit layout')
  const shortRow = $('.row[data-index="2"]')
  const shortHeight = shortRow.offsetHeight
  const shortTitle = shortRow.querySelector('.text')
  const bottomPadding = (row) => row.getBoundingClientRect().bottom - row.querySelector('.meta').getBoundingClientRect().bottom
  for (const index of [0, 1]) {
    const row = $(`.row[data-index="${index}"]`)
    const title = row.querySelector('.text')
    expect(title.clientHeight >= shortTitle.clientHeight * 2, 'long titles wrap to a second line in narrow mode')
    expect(title.title === title.textContent, 'the full narrow title is available on hover')
    expect(row.offsetHeight - shortHeight === title.clientHeight - shortTitle.clientHeight, 'only wrapping makes the commit row taller')
    expect(bottomPadding(row) >= 9 && bottomPadding(row) === bottomPadding(shortRow), 'wrapped and short commits have the same space beneath their metadata')
    const graphEnd = row.querySelector('.graph').getBoundingClientRect().bottom
    expect(Math.abs(graphEnd - row.nextElementSibling.getBoundingClientRect().top) < 0.1, 'the graph reaches the next row regardless of height')
  }
  const viewport = $('.viewport')
  viewport.scrollTop = $('.row[data-index="1"]').offsetTop + 60
  const firstVisible = () => [...viewport.querySelectorAll('.row')].find((row) => row.getBoundingClientRect().bottom > viewport.getBoundingClientRect().top)
  expect(firstVisible()?.dataset.index === '1', 'wrapped row starts at the top of the viewport')
  await until(() => !shortRow.isConnected, 'scroll renders rows')
  const beforeRefresh = firstVisible()
  const requestsBeforeRefresh = pageRequests
  listeners['repo.changed']({ root })
  await until(() => pageRequests > requestsBeforeRefresh && !beforeRefresh.isConnected, 'refreshed commit rows')
  expect(firstVisible()?.dataset.index === '1' && viewport.scrollTop - firstVisible().offsetTop === 60, 'refresh keeps the same commit and offset in view')
  panel.style.width = '515px'
  const firstRow = () => $('.row[data-index="0"]')
  await until(() => firstRow()?.offsetHeight === shortHeight, 'a title that fits after widening gives back the extra space')
  expect(firstRow().classList.contains('two'), 'widening can reflow a title while staying in narrow mode')
  expect(firstVisible()?.dataset.index === '1' && viewport.scrollTop - firstVisible().offsetTop === 60, 'reflow keeps the previously first visible commit in place')
  panel.style.width = '800px'
  await until(() => $('.row.columns'), 'return to the wide commit layout')
  expect($('.row[data-index="1"] .text').clientHeight === $('.row[data-index="2"] .text').clientHeight, 'wide titles use one line')
  $('.node-row[data-key="' + topic + '"]').click()
  await until(() => branchIs(topic) && $('.row'), 'branch selected')
  $('.viewport').scrollTop = 20000
  await until(() => $('.row[data-index="54"]'), 'second page visible')
  mouse(54); mouse(56, true)
  await until(() => selected() === '54,56' && file('src/chosen.ts'), 'multi-select shows its files')
  // One button folds all folders or opens them, another hides them: the files keep their order, each with its folder after it.
  const tool = (title) => [...doc.querySelectorAll('[data-section="files"] .sec-head .tool')].find((b) => !b.hidden && b.title.startsWith(title))
  const shownFiles = () => [...doc.querySelectorAll('[data-section="files"] .ft-row.file')].map((r) => r.dataset.key).join()
  const inFolders = shownFiles()
  expect(tool('Collapse all') && !tool('Expand all'), 'with all folders open the button folds them')
  tool('Collapse all').click()
  expect(!file('src/chosen.ts') && tool('Expand all') && !tool('Collapse all'), 'then it opens them')
  tool('Expand all').click()
  expect(shownFiles() === inFolders, 'all folders are open again')
  tool('Hide folders').click()
  expect(!$('.ft-dir') && shownFiles() === inFolders && file('src/chosen.ts').querySelector('.dir').textContent === 'src', 'a list in the same order, with the folder after the name: ' + shownFiles())
  expect(!tool('Collapse all') && !tool('Expand all') && !$('[data-section="files"]').classList.contains('collapsed'), 'no folders, nothing to fold')
  tool('Show folders').click()
  expect($('.ft-dir') && !$('[data-section="files"] .dir') && tool('Collapse all'), 'the folders are back')
  const search = fileSearch('input')
  expect(search, 'the Files section has its own search')
  expect(!$('[data-section="files"] .filters'), 'the Files section has no commit filters')
  $('.ft-dir').click()
  $('.ft-dir').focus()
  key($('.ft-dir'), '/', 'Slash')
  expect(doc.activeElement === search, 'slash from the file tree focuses its search')
  search.value = 'SRC/CHOSEN'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => file('src/chosen.ts') && !file('a.ts'), 'typing matches the full path, including files in collapsed folders')
  expect(!file('src/a0.ts') && selected() === '54,56' && !commitSearch('input').value, 'file search narrows only the file tree')
  key(search, 'ArrowDown')
  expect(doc.activeElement.matches('.ft-row'), 'down from file search focuses the results')
  key(doc.activeElement, 'C', 'KeyC', true)
  expect(!file('src/chosen.ts'), 'match case excludes a path with a different case')
  search.focus()
  search.value = '^src/chosen\\.ts$'
  fileSearch('button:first-of-type').click()
  key(search, 'Enter')
  expect(file('src/chosen.ts') && !file('src/a0.ts'), 'regex search matches the intended path')
  search.value = '['
  key(search, 'Enter')
  expect(search.getAttribute('aria-invalid') === 'true', 'an invalid regex is reported in the search field')
  search.focus()
  key(search, 'Escape')
  expect(!search.value && file('a.ts') && !file('src/chosen.ts'), 'clearing search restores the previous folder state')
  key(search, 'Escape')
  expect(doc.activeElement.matches('.ft-row'), 'a second Escape returns to the file tree')
  $('.ft-dir').click()
  const [firstDetail, nextDetail] = [...doc.querySelectorAll('.cl-head')]
  expect(firstDetail.getAttribute('aria-expanded') === 'false' && nextDetail.getAttribute('aria-expanded') === 'false', 'multi-selection initially folds the descriptions')
  firstDetail.click()
  await until(() => $('.cl-message'), 'the first description opens separately')
  expect($('.cl-message').textContent === detailsMessage, 'the authored body keeps paragraph breaks without repeating the title')
  const metadata = $('.cl-metadata')
  expect(metadata?.textContent.includes('main, topic') && metadata.textContent.includes(hash(54)), 'branches and full hash are grouped as metadata')
  expect([...metadata.querySelectorAll('dt')].some((term) => term.textContent === 'Committer' && term.nextElementSibling.textContent.startsWith('B')), 'a different committer has a separate field')
  expect(metadata.querySelectorAll('.hash-link').length === 2, 'parent commits remain actionable')
  firstDetail.focus()
  firstDetail.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  expect(doc.activeElement === nextDetail, 'arrow keys move between description headers')
  nextDetail.click()
  await until(() => nextDetail.parentElement.querySelector('.cl-metadata'), 'a subject-only commit shows its metadata')
  expect(!nextDetail.parentElement.querySelector('.cl-message'), 'a subject-only commit has no empty message block')
  file('src/chosen.ts').click()
  expect(openCount === 1, 'opening the file reaches the diff')
  $('.ft-dir').click()
  search.value = '^src/chosen\\.ts$'
  key(search, 'Enter')
  $('.ft-dir').click()
  expect(!file('src/chosen.ts'), 'a folder can be folded within the results')
  listeners['diff.current']({ root, path: 'src/chosen.ts' })
  expect(file('src/chosen.ts')?.classList.contains('current'), 'Diff navigation reveals the matching file in the results')
  switchTo(b)
  await until(() => branchIs('HEAD') && selected() === '' && !file('src/chosen.ts'), 'untouched worktree on HEAD with empty selection')
  expect(!search.value && fileSearch('button[aria-pressed="true"]') === null, 'another worktree starts with its own search state')
  mouse(2)
  await until(() => selected() === '2' && file('a.ts'), 'second worktree selection')
  file('a.ts').click()
  switchTo(a)
  await until(restore, 'return restores branch, deep multi-selection and file')
  mount()
  await until(restore, 'a new frame restores branch, deep multi-selection and file')
  expect(fileSearch('input').value === '^src/chosen\\.ts$' && !file('a.ts') && !file('src/a0.ts'), 'a fresh frame restores the file search and its regex switch')
  const chosen = file('src/chosen.ts').getBoundingClientRect()
  const tree = $('.ft').getBoundingClientRect()
  expect(chosen.top >= tree.top - 1 && chosen.bottom <= tree.bottom + 1, 'the restored file must be visible in its tree')
  expect(openCount === 2, 'restoring the file must leave the Diff tab alone')
  const toggle = () => $('.toolbar button[aria-label="Review"]')
  const refresh = $('.toolbar button[aria-label="Refresh"]')
  expect(toggle()?.nextElementSibling === refresh && toggle().getBoundingClientRect().right <= refresh.getBoundingClientRect().left, 'Review is immediately left of Refresh')
  expect(!$('.sec-head [aria-label="Discussions and drafts"]').getClientRects().length, 'review entry points hidden in the journal')
  const collapsed = (id) => $('.col-section[data-section="' + id + '"]').classList.contains('collapsed')
  toggle().click()
  await until(() => file('src/one.ts') && toggle().getAttribute('aria-pressed') === 'true', 'full review files')
  await until(() => $('.ft-note[data-key="src/one.ts/#review-note"]'), 'review notes reach the file tree')
  expect(!$('.ft-note[data-key="src/one.ts/#outdated"]'), 'outdated thread stays out of the active tree')
  expect(['commits', 'branches', 'details'].every(collapsed) && !collapsed('files'), 'review focuses files')
  $('.col-section[data-section="commits"] .sec-toggle').click()
  expect(commitSearch('input').getBoundingClientRect().height > 0 && $('.filters').getBoundingClientRect().height > 0, 'ordinary filters in the expanded section')
  commitSearch('.toggle').click()
  expect(commitSearch('.toggle').classList.contains('on'), 'review regex preference set')
  commitSearch('input').value = 'review only'
  key(commitSearch('input'), 'Enter')
  await until(() => $('.row[data-index="0"]') && !$('.row[data-index="1"]'), 'review filters affect the log')
  expect(file('src/one.ts') && file('src/tip1.ts'), 'full branch files survive filtering')
  fileSearch('input').value = 'one.ts'
  key(fileSearch('input'), 'Enter')
  expect(file('src/one.ts') && !file('src/tip1.ts') && $('.ft-note[data-key="src/one.ts/#review-note"]'), 'file search in Review keeps the matching file and its discussions')
  file('src/one.ts').click()
  expect(reviewOpened === 'src/one.ts', 'opens the matching path in the live review diff')
  key(fileSearch('input'), 'Escape')
  $('.ft').scrollTop = 720
  tip = 2
  listeners['repo.changed']({ root })
  await until(() => file('src/tip2.ts') && file('src/one.ts')?.classList.contains('current'), 'new HEAD updates review without losing current file')
  await until(() => $('.ft-note[data-key="src/one.ts/#note-54"]'), 'threads reload at the new HEAD')
  expect($('.ft').scrollTop === 720, 'a new HEAD keeps the reading position among discussions')
  file('src/tip2.ts').scrollIntoView({ block: 'nearest' })
  file('src/tip2.ts').click()
  mount()
  await until(() => toggle()?.getAttribute('aria-pressed') === 'true' && file('src/tip2.ts')?.classList.contains('current') && $('.ft-note[data-key="src/one.ts/#note-54"]'), 'restores review and threads after frame reload')
  const current = file('src/tip2.ts').getBoundingClientRect()
  expect(current.top >= $('.ft').getBoundingClientRect().top - 1 && current.bottom <= $('.ft').getBoundingClientRect().bottom + 1, 'the selected file stays visible below restored discussions')
  toggle().click()
  await until(restore, 'leaving review restores prior log filter, selection and file')
  expect(fileSearch('input').value === '^src/chosen\\.ts$', 'leaving Review restores the journal file search')
  key(fileSearch('input'), 'Escape')
  expect($('.ft-dir').getAttribute('aria-expanded') === 'false', 'revealing the result across reloads keeps its folder folded in the full tree')
  $('.ft-dir').click()
  expect(!commitSearch('input').value && !commitSearch('.toggle').classList.contains('on'), 'review search and flags leave journal search intact')
  commitSearch('input').value = 'still typing'
  commitSearch('input').dispatchEvent(new Event('input', { bubbles: true }))
  toggle().click()
  await until(() => toggle()?.getAttribute('aria-pressed') === 'true', 'entering before search debounce fires')
  toggle().click()
  await until(() => commitSearch('input').value === 'still typing' && toggle()?.getAttribute('aria-pressed') === 'false', 'an unapplied journal query survives review')
  commitSearch('input').value = ''
  key(commitSearch('input'), 'Enter')
  await until(() => {
    const row = $('.row.columns')
    if (row) $('.viewport').scrollTop = row.offsetHeight * 54
    return $('.row[data-index="54"]')
  }, 'the unfiltered log returns')
  let release
  holdFiles = new Promise((done) => { release = done })
  mouse(54)
  switchTo(b)
  await until(() => selected() === '2' && file('a.ts')?.classList.contains('current'), 'second worktree restores its own file')
  release()
  await new Promise((done) => setTimeout(done, 50))
  expect(selected() === '2' && file('a.ts').classList.contains('current'), 'late file response must preserve current worktree')
  holdPage = new Promise((done) => { release = done })
  switchTo(a)
  await until(() => !holdPage, 'delayed log request started')
  switchTo(b)
  await until(() => selected() === '2' && file('a.ts')?.classList.contains('current'), 'newer worktree restored before stale page')
  release()
  await new Promise((done) => setTimeout(done, 50))
  expect(selected() === '2', 'stale page must leave current selection intact')
  branches = ['main']
  switchTo(a)
  await until(() => branchIs('HEAD') && selected() === '54', 'removed branch falls back to HEAD and restores surviving commit')
  $('.node-row[data-key="HEAD"]').click()
  await until(() => !$('.node-row.filtered') && $('.row'), 'explicit all branches')
  mount()
  await until(() => $('.row') && $('.node-row') && !$('.node-row.filtered'), 'all branches also survives a fresh frame')
  count = 350
  switchTo('/third')
  await until(() => branchIs('HEAD') && $('.row'), 'large worktree')
  await until(() => { $('.viewport').scrollTop = 100000; return $('.row[data-index="349"]') }, 'oldest loaded commit')
  mouse(349)
  await until(() => selected() === '349', 'oldest selected')
  shift = 1
  listeners['repo.changed']({root})
  await until(() => selected() === '350', 'refresh keeps the selected commit below the old page boundary')
  commitSearch('input').value = 'narrow filter'
  key(commitSearch('input'), 'Enter')
  await until(() => $('.row[data-index="0"]') && !$('.row[data-index="1"]'), 'filtered to a single commit')
  reveal = {repo: repo(root), hash: hash(6)}
  mount()
  await until(() => selected() === '7' && !commitSearch('input').value, 'Workflow reveal takes precedence over persisted search')
  await until(() => file('src/chosen.ts'), 'the revealed commit loads files')
  $('.ft-dir').click()
  fileSearch('input').value = 'chosen.ts'
  key(fileSearch('input'), 'Enter')
  for (let i = 0; i < 2; i++) {
    mount()
    await until(() => file('src/chosen.ts') && !file('a.ts'), 'the query returns without an open diff')
  }
  key(fileSearch('input'), 'Escape')
  expect($('.ft-dir').getAttribute('aria-expanded') === 'false', 'two frame reloads preserve folded folders without an open diff')
}
run().then(() => 'ok', (error) => String(error.stack)).then((body) => fetch('/result', { method: 'POST', body }))
