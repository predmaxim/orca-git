import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import * as main from './main.ts'
import { fixture, host } from './testkit.ts'

const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
function base(root: string, remote = 'origin', at = 'HEAD~2') {
  git(root, 'remote', 'add', remote, '.')
  git(root, 'update-ref', `refs/remotes/${remote}/main`, git(root, 'rev-parse', at))
  git(root, 'symbolic-ref', `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`)
}

test('review snapshot pins both ends, includes all commits and uses the sole non-origin remote', async () => {
  const root = fixture()
  try {
    const worker = await mountWorker(main, { host: host(root) })
    await assert.rejects(worker.request('review.snapshot', { root }), /default branch/i)
    base(root, 'upstream')
    git(root, 'switch', '-qc', 'feature')
    git(root, 'mv', 'one.txt', 'renamed.txt')
    git(root, 'rm', '-q', 'two.txt')
    git(root, 'commit', '-qm', 'move and remove')
    let head = git(root, 'rev-parse', 'HEAD')
    const tree = git(root, 'rev-parse', 'HEAD^{tree}')
    const from = git(root, 'rev-parse', 'upstream/main')
    const history = Array.from({ length: 505 }, (_, i) => `commit refs/heads/feature\nmark :${i + 1}\ncommitter Tester <test@example.com> ${1700000000 + i} +0000\ndata 1\nx\nfrom ${i === 0 ? head : ':' + i}\n\n`).join('')
    execFileSync('git', ['fast-import', '--quiet'], { cwd: root, input: history })
    head = git(root, 'rev-parse', 'HEAD')
    assert.equal(git(root, 'rev-parse', 'HEAD^{tree}'), tree)
    const snapshot = await worker.request('review.snapshot', { root })
    assert.deepEqual([snapshot.branch, snapshot.base, snapshot.head, snapshot.from], ['feature', 'upstream/main', head, from])
    assert.equal(snapshot.hashes.length, 508)
    assert.deepEqual(snapshot.files.map(f => [f.status, f.path, f.oldPath]), [['R', 'renamed.txt', 'one.txt'], ['A', 'three.txt', undefined]])
    assert.ok(snapshot.files.every(f => f.to === head && f.from === from))
    git(root, 'update-ref', 'refs/remotes/upstream/main', head)
    assert.deepEqual((await worker.request('review.snapshot', { root })).files, [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mode switches and HEAD refresh keep manual selection, can lose a file and never raise the editor', async () => {
  const root = fixture()
  try {
    base(root)
    let opens = 0
    const h = host(root, { 'editor.open': () => { opens++; return { opened: true } } })
    let worker = await mountWorker(main, { host: h })
    const head = git(root, 'rev-parse', 'HEAD')
    const input = { root, path: 'three.txt', to: head, hashes: [head] }
    await worker.request('diff.open', input)
    const manual = await worker.request('diff.state', { root })
    assert.deepEqual(await worker.request('review.mode', { root, active: true }), { active: true })
    let state = await worker.request('diff.state', { root })
    assert.equal(state?.review, true)
    assert.equal(state?.files[state.index]?.from, git(root, 'rev-parse', 'origin/main'))
    assert.equal(opens, 1)
    git(root, 'rm', '-q', 'three.txt')
    git(root, 'commit', '-qm', 'remove')
    await worker.request('review.diffRefresh', { root })
    state = await worker.request('diff.state', { root })
    assert.deepEqual(state?.files, [])
    assert.match(state?.reason ?? '', /three.txt/)
    assert.equal(opens, 1)
    await worker.deactivate()
    worker = await mountWorker(main, { host: h })
    assert.equal((await worker.request('review.mode', { root })).active, true)
    assert.deepEqual((await worker.request('diff.state', { root }))?.files, [])
    writeFileSync(join(root, 'three.txt'), 'again')
    git(root, 'add', 'three.txt')
    git(root, 'commit', '-qm', 'back')
    await worker.request('review.diffRefresh', { root })
    state = await worker.request('diff.state', { root })
    assert.equal(state?.files[state.index]?.path, 'three.txt')
    await worker.request('review.mode', { root, active: false })
    assert.deepEqual(await worker.request('diff.state', { root }), manual)
    assert.deepEqual(worker.posts.at(-1), { event: 'diff.show', payload: { root } })
    assert.equal(opens, 1)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('empty review opens discussions explicitly and idles without opening any editor', async () => {
  const root = fixture()
  try {
    base(root, 'origin', 'HEAD')
    let opens = 0
    const worker = await mountWorker(main, { host: host(root, { 'editor.open': () => { opens++; return { opened: true } } }) })
    await worker.request('review.mode', { root, active: true })
    await worker.request('review.diffRefresh', { root })
    assert.equal(await worker.request('diff.state', { root }), null)
    assert.equal(opens, 0)
    assert.deepEqual(await worker.request('review.diffOpen', { root }), { ok: true })
    const state = await worker.request('diff.state', { root })
    assert.equal(state?.list, true)
    assert.deepEqual(state?.files, [])
    assert.equal(opens, 1)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('review refuses unrelated histories and stale clicks, follows an external branch and detects rewrites', async () => {
  const root = fixture()
  try {
    base(root)
    const worker = await mountWorker(main, { host: host(root) })
    const snapshot = await worker.request('review.snapshot', { root })
    await worker.request('review.mode', { root, active: true })
    const file = snapshot.files[0]
    const open = { root, path: file.path, to: file.to, from: file.from }
    assert.deepEqual(await worker.request('review.diffOpen', open), { ok: true })
    git(root, 'switch', '-qc', 'other', 'HEAD~1')
    assert.equal((await worker.request('review.diffOpen', open)).ok, false)
    await worker.request('review.diffRefresh', { root })
    assert.equal((await worker.request('diff.state', { root }))?.branch, 'other')
    assert.equal((await worker.request('review.snapshot', { root })).hashes.length, 1)
    const unrelated = git(root, 'commit-tree', git(root, 'rev-parse', 'HEAD^{tree}'), '-m', 'other history')
    git(root, 'update-ref', 'refs/remotes/origin/main', unrelated)
    await assert.rejects(worker.request('review.snapshot', { root }), /common ancestor/i)
    await worker.request('review.diffRefresh', { root })
    const state = await worker.request('diff.state', { root })
    assert.deepEqual(state?.files, [])
    assert.match(state?.reason ?? '', /common ancestor/i)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('review paging never mixes snapshots or loops on a Git path too large for Orca', async () => {
  const { reviewPage } = await import('./headReview.ts')
  const file = { status: 'A', path: 'я'.repeat(320), from: 'a'.repeat(40), to: 'b'.repeat(40) }
  const review = { branch: 'main', base: 'origin/main', head: file.to, from: file.from, hashes: Array(16001).fill(file.to), files: Array(3500).fill(file) }
  let page = reviewPage(review, 'one')
  let hashes = 0, files = 0
  for (;;) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1_000_000)
    hashes += page.hashes.length
    files += page.files.length
    if (!page.next) break
    page = reviewPage(review, 'one', page.next)
  }
  assert.equal(hashes, review.hashes.length)
  assert.equal(files, review.files.length)
  assert.throws(() => reviewPage({ ...review, hashes: [], files: [{ ...file, path: 'x'.repeat(1_100_000) }] }, 'one'), /large/i)
})

test('an external commit refreshes an open review with only its repo watcher running', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    base(root)
    const snapshot = await worker.request('review.snapshot', { root })
    await worker.request('review.mode', { root, active: true })
    await worker.request('review.diffOpen', { root, path: 'three.txt', to: snapshot.head, from: snapshot.from })
    await worker.request('repo.watch', { root })
    writeFileSync(join(root, 'three.txt'), 'from a terminal')
    git(root, 'commit', '-qam', 'external edit')
    const head = git(root, 'rev-parse', 'HEAD')
    const deadline = Date.now() + 6000
    let state = await worker.request('diff.state', { root })
    while (state?.head !== head && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
      state = await worker.request('diff.state', { root })
    }
    assert.equal(state?.head, head)
    assert.equal(state?.files[state.index].newBlob, git(root, 'rev-parse', 'HEAD:three.txt'))
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('opening a note on deleted lines restores the original cumulative range after HEAD changes', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const filePath = join(root, 'one.txt')
    writeFileSync(filePath, 'first\nkeep\nremove me\nlast\n')
    git(root, 'commit', '-qam', 'base with four lines')
    base(root, 'origin', 'HEAD')
    const from = git(root, 'rev-parse', 'HEAD')
    writeFileSync(filePath, 'changed first\nkeep\nremove me\nlast\n')
    git(root, 'commit', '-qam', 'change the first line')
    writeFileSync(filePath, 'changed first\nkeep\nlast\n')
    git(root, 'commit', '-qam', 'remove line three')
    const to = git(root, 'rev-parse', 'HEAD')
    await worker.request('review.mode', { root, active: true })
    const snapshot = await worker.request('review.snapshot', { root })
    const note = await worker.request('notes.add', { root, branch: snapshot.branch, head: to, draft: {
      path: 'one.txt', side: 'old', rev: from, blob: git(root, 'rev-parse', from + ':one.txt'),
      start: { line: 3, col: 0 }, end: { line: 3, col: 9 }, quote: 'remove me', body: 'Why remove this line?'
    } })
    assert.ok(note.ok && note.note)
    writeFileSync(filePath, 'changed first\nkeep\nremove me\nlast\n')
    git(root, 'commit', '-qam', 'restore line three')
    assert.deepEqual(await worker.request('notes.open', { root, id: note.note.id }), { ok: true })
    const tab = await worker.request('diff.state', { root })
    assert.equal(tab?.historical, true)
    assert.deepEqual([tab.files[tab.index].from, tab.files[tab.index].to], [from, to])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

const SIX = 'l1\nl2\nl3\nl4\nl5\nl6\n'
/** Commits `text` as `file` with `message`; its hash. */
function write(root: string, file: string, text: string, message: string) {
  writeFileSync(join(root, file), text)
  git(root, 'add', '--', file)
  git(root, 'commit', '-qm', message)
  return git(root, 'rev-parse', 'HEAD')
}
/** A draft on the new side of `path` at `rev`, line `line`. */
const noteOn = (root: string, rev: string, path: string, line: number) => ({
  path, side: 'new' as const, rev, blob: git(root, 'rev-parse', `${rev}:${path}`), start: { line, col: 0 }, end: { line, col: 1 }, quote: 'l', body: 'why?'
})
/** Branch `feature` from main's tip, which `origin/HEAD` names; the tip. */
function feature(root: string) {
  base(root, 'origin', 'HEAD')
  git(root, 'switch', '-qc', 'feature')
  return git(root, 'rev-parse', 'HEAD')
}

test('the snapshot lists HEAD\'s first parents in the branch', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', 'a\n', 'A')
    git(root, 'switch', '-qc', 'side')
    const B = write(root, 'b.txt', 'b\n', 'B')
    git(root, 'switch', '-q', 'feature')
    const C = write(root, 'c.txt', 'c\n', 'C')
    git(root, 'merge', '-q', '--no-ff', '-m', 'M', 'side')
    const M = git(root, 'rev-parse', 'HEAD')
    const snapshot = await worker.request('review.snapshot', { root })
    assert.deepEqual(snapshot.chain, [M, C, A])
    assert.ok(snapshot.hashes.includes(B) && !snapshot.chain.includes(B))
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a first page with a long view and chain stays under the answer limit and loses no hash', async () => {
  const { reviewPage } = await import('./headReview.ts')
  const many = (n: number, seed: number) => Array.from({ length: n }, (_, i) => (seed * 100000 + i).toString(16).padStart(40, '0'))
  const hashes = many(9000, 1)
  const review = { branch: 'feature', base: 'origin/main', head: hashes[0], from: 'f'.repeat(40), hashes, files: [], chain: many(8000, 2), view: { from: 'e'.repeat(40), to: hashes[0], hashes: many(8000, 3) } }
  const first = reviewPage(review, 'id')
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 900_000, 'page 0 fits')
  const rest = []
  for (let cursor = first.next; cursor; ) { const page = reviewPage(review, 'id', cursor); rest.push(...page.hashes); cursor = page.next }
  assert.deepEqual([...first.hashes, ...rest], hashes)
})

test('a view the panel picks takes the tab out of a note\'s original context', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const from = feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    write(root, 'b.txt', 'b\n', 'add b')
    const added = await worker.request('notes.add', { root, branch: 'feature', head: A, view: { from, to: A }, draft: noteOn(root, A, 'a.txt', 3) })
    assert.ok(added.ok && added.note)
    const state = () => worker.request('diff.state', { root })
    const id = added.note.id
    const open = async () => assert.equal((await worker.request('notes.open', { root, id })).ok, true)
    // In the whole branch: the next HEAD (the whole branch again) keeps the context, as before; a view leaves it.
    await open()
    assert.equal((await state())?.historical, true)
    await worker.request('review.diffRefresh', { root, branch: 'feature', view: null })
    assert.equal((await state())?.historical, true)
    await worker.request('review.diffRefresh', { root, branch: 'feature', view: { from, to: A } })
    assert.ok(!(await state())?.historical && (await state())?.view?.to === A)
    // In a view: the same view sent again keeps the context; the whole branch leaves it.
    await open()
    await worker.request('review.diffRefresh', { root, branch: 'feature', view: { from, to: A } })
    assert.equal((await state())?.historical, true)
    await worker.request('review.diffRefresh', { root, branch: 'feature', view: null })
    assert.ok(!(await state())?.historical && !(await state())?.view)
    // A refresh naming no view (a tab asking to be built anew) leaves the view the panel picked.
    await worker.request('review.diffRefresh', { root, branch: 'feature', view: { from, to: A } })
    await worker.request('review.diffRefresh', { root, branch: 'feature' })
    assert.equal((await state())?.view?.to, A)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a note\'s original context keeps the view after Orca restarts the worker', async () => {
  const root = fixture()
  const h = host(root)
  let worker = await mountWorker(main, { host: h })
  try {
    const from = feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    write(root, 'b.txt', 'b\n', 'add b')
    const added = await worker.request('notes.add', { root, branch: 'feature', head: A, view: { from, to: A }, draft: noteOn(root, A, 'a.txt', 3) })
    assert.ok(added.ok && added.note)
    assert.deepEqual(await worker.request('review.diffOpen', { root, path: 'a.txt' }), { ok: true })
    assert.deepEqual(await worker.request('review.diffRefresh', { root, branch: 'feature', view: { from, to: A } }), { ok: true })
    await worker.deactivate()
    worker = await mountWorker(main, { host: h })
    assert.equal((await worker.request('notes.open', { root, id: added.note.id })).ok, true)
    assert.equal((await worker.request('diff.state', { root }))?.historical, true)
    await worker.request('review.diffRefresh', { root, branch: 'feature', view: { from, to: A } })
    assert.equal((await worker.request('diff.state', { root }))?.historical, true, 'the same view keeps the context')
    await worker.request('review.diffRefresh', { root, branch: 'feature', view: null })
    assert.ok(!(await worker.request('diff.state', { root }))?.historical, 'the whole branch leaves the context')
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a view snapshot lists the files of one commit and of a run', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const from = feature(root)
    const A = write(root, 'a.txt', SIX, 'add a')
    const B = write(root, 'b.txt', 'b\n', 'add b')
    const C = write(root, 'c.txt', 'c\n', 'add c')
    const one = await worker.request('review.snapshot', { root, view: { from: A, to: B } })
    assert.deepEqual(one.files.map(f => f.path), ['b.txt'])
    assert.ok(one.files.every(f => f.from === A && f.to === B))
    assert.deepEqual(one.view, { from: A, to: B, hashes: [B], subject: 'add b' })
    assert.deepEqual([one.head, one.from, one.hashes], [C, from, [C, B, A]])
    assert.equal(one.gone, undefined)
    const run = await worker.request('review.snapshot', { root, view: { from, to: C } })
    assert.deepEqual(run.files.map(f => f.path), ['a.txt', 'b.txt', 'c.txt'])
    assert.deepEqual(run.view, { from, to: C, hashes: [C, B, A] })
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a view whose commit left the branch comes back as the whole branch', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    const A = write(root, 'a.txt', SIX, 'add a')
    const B = write(root, 'b.txt', 'b\n', 'add b')
    git(root, 'commit', '-q', '--amend', '-m', 'add b again')
    const page = await worker.request('review.snapshot', { root, view: { from: A, to: B } })
    assert.equal(page.gone, true)
    assert.equal(page.view, undefined)
    assert.deepEqual(page.files.map(f => f.path), ['a.txt', 'b.txt'])
    const head = git(root, 'rev-parse', 'HEAD')
    for (const view of [{ from: head, to: A }, { from: 'x', to: head }, { to: head }, 'nope']) {
      assert.equal((await worker.request('review.snapshot', { root, view } as any)).gone, true)
    }
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('notes.add refuses a view whose commit left the branch', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    const B = write(root, 'b.txt', 'b\n', 'add b')
    git(root, 'commit', '-q', '--amend', '-m', 'add b again')
    const head = git(root, 'rev-parse', 'HEAD')
    // The draft fits the whole branch: only the view it was typed in is gone.
    const result = await worker.request('notes.add', { root, branch: 'feature', head, view: { from: A, to: B }, draft: noteOn(root, head, 'b.txt', 1) })
    assert.equal(result.ok, false)
    assert.match(!result.ok ? result.reason : '', /review changed/i)
    assert.deepEqual((await worker.request('notes.list', { root })).notes, [])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a note added in a commit view keeps the view as its range', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    const B = write(root, 'b.txt', 'b\n', 'add b')
    const C = write(root, 'c.txt', 'c\n', 'add c')
    const added = await worker.request('notes.add', { root, branch: 'feature', head: C, view: { from: A, to: B }, draft: noteOn(root, B, 'b.txt', 1) })
    assert.ok(added.ok && added.note)
    assert.deepEqual([added.note.range, added.note.rev], [{ from: A, to: B }, B])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a note added on the shown HEAD survives a new commit', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const from = feature(root)
    await worker.request('review.mode', { root, active: true })
    write(root, 'a.txt', SIX, 'add a')
    const shown = write(root, 'b.txt', 'b\n', 'add b')
    write(root, 'c.txt', 'c\n', 'add c')
    const added = await worker.request('notes.add', { root, branch: 'feature', head: shown, draft: noteOn(root, shown, 'b.txt', 1) })
    assert.ok(added.ok && added.note)
    assert.deepEqual(added.note.range, { from, to: shown })
    const id = added.note.id
    assert.equal((await worker.request('notes.reply', { root, id, body: 'more', branch: 'feature', head: shown } as any)).ok, true)
    assert.equal((await worker.request('notes.resolve', { root, id, resolved: true, branch: 'feature', head: shown } as any)).ok, true)
    const stranger = await worker.request('notes.add', { root, branch: 'feature', head: 'f'.repeat(40), draft: noteOn(root, shown, 'b.txt', 1) })
    assert.equal(stranger.ok, false)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the whole branch refuses notes and drafts for a HEAD the branch grew past, a view takes them', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const from = feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    const shown = write(root, 'b.txt', 'b\n', 'add b')
    write(root, 'a.txt', SIX.replace('3', 'three'), 'edit a')
    const anchor = { ...noteOn(root, shown, 'a.txt', 1), quote: undefined, body: undefined }
    // The cards of a whole-branch tab still on `shown` would land on the newer file's lines.
    await assert.rejects(worker.request('notes.review', { root, branch: 'feature', head: shown }), /changed/i)
    await assert.rejects(worker.request('drafts.place', { root, branch: 'feature', head: shown, anchors: [{ anchor, branch: 'feature' }] }), /changed/i)
    const view = { from, to: A }
    assert.ok((await worker.request('notes.review', { root, branch: 'feature', head: shown, view })).notes)
    assert.equal((await worker.request('drafts.place', { root, branch: 'feature', head: shown, view, anchors: [{ anchor, branch: 'feature' }] })).length, 1)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('notes.review in a view hides newer notes and names the commit that outdated a note', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const from = feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    const early = await worker.request('notes.add', { root, branch: 'feature', head: A, view: { from, to: A }, draft: noteOn(root, A, 'a.txt', 3) })
    const B = write(root, 'a.txt', SIX.replace('l3', 'L3'), 'rewrite line 3')
    const C = write(root, 'c.txt', 'c\n', 'add c')
    const late = await worker.request('notes.add', { root, branch: 'feature', head: C, draft: noteOn(root, C, 'a.txt', 5) })
    assert.ok(early.ok && early.note && late.ok && late.note)
    const find = (list: { notes: { id: string }[] }, id: string) => list.notes.find(n => n.id === id) as any
    const inA = await worker.request('notes.review', { root, branch: 'feature', head: C, view: { from, to: A } })
    assert.deepEqual([find(inA, early.note.id).reviewPath, find(inA, early.note.id).start.line, find(inA, early.note.id).outdated, find(inA, early.note.id).changedBy], ['a.txt', 3, true, B])
    assert.deepEqual([find(inA, late.note.id).reviewPath, find(inA, late.note.id).outdated], [undefined, undefined])
    const whole = await worker.request('notes.review', { root, branch: 'feature', head: C })
    assert.deepEqual([find(whole, early.note.id).reviewPath, find(whole, early.note.id).outdated, find(whole, early.note.id).changedBy], [undefined, true, B])
    assert.equal(find(whole, late.note.id).reviewPath, 'a.txt')
    await assert.rejects(worker.request('notes.review', { root, branch: 'feature', head: C, view: { from: C, to: A } }), /review changed/i)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('notes.review in a view names the commit that outdated a note on its stored lines, not the view\'s', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    await worker.request('review.mode', { root, active: true })
    const TEN = Array.from({ length: 10 }, (_, i) => `l${i + 1}\n`).join('')
    const C = write(root, 'a.txt', TEN, 'add a')
    const added = await worker.request('notes.add', { root, branch: 'feature', head: C, draft: noteOn(root, C, 'a.txt', 5) })
    assert.ok(added.ok && added.note)
    const D = write(root, 'a.txt', 'x1\nx2\n' + TEN, 'two lines on top')
    const E = write(root, 'a.txt', 'x1\nx2\n' + TEN.replace('l5', 'L5'), 'rewrite l5')
    // Rewrites the line the view shows the note on (7 in D), not the noted one.
    const F = write(root, 'a.txt', 'x1\nx2\n' + TEN.replace('l5', 'L5').replace('l7', 'L7'), 'rewrite l7')
    const find = (list: { notes: { id: string }[] }, id: string) => list.notes.find(n => n.id === id) as any
    const inD = find(await worker.request('notes.review', { root, branch: 'feature', head: F, view: { from: C, to: D } }), added.note.id)
    assert.deepEqual([inD.reviewPath, inD.start.line, inD.outdated, inD.changedBy], ['a.txt', 7, true, E])
    assert.equal(find(await worker.request('notes.review', { root, branch: 'feature', head: F }), added.note.id).changedBy, E)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('view of a merge commit uses its first parent', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    write(root, 'a.txt', SIX, 'add a')
    git(root, 'switch', '-qc', 'side')
    write(root, 's.txt', 'side\n', 'side work')
    git(root, 'switch', '-q', 'feature')
    const F = write(root, 'f.txt', 'f\n', 'feature work')
    git(root, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
    const M = git(root, 'rev-parse', 'HEAD')
    const page = await worker.request('review.snapshot', { root, view: { from: F, to: M } })
    assert.deepEqual(page.view?.hashes, git(root, 'rev-list', M, '^' + F).split('\n'))
    assert.equal(page.view?.hashes.length, 2)
    assert.deepEqual(page.files.map(f => f.path), ['s.txt'])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a view pages its files', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const from = feature(root)
    // Index entries only: paths too long for a checkout, and 1000 files without writing one.
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: 'x\n', encoding: 'utf8' }).trim()
    const path = (i: number) => ['a', 'b', 'c', 'd'].map(c => c.repeat(200)).join('/') + `/${i}.txt`
    const add = (first: number, message: string) => {
      execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: root, input: Array.from({ length: 500 }, (_, i) => `100644 ${blob}\t${path(first + i)}\n`).join('') })
      git(root, 'commit', '-qm', message)
      return git(root, 'rev-parse', 'HEAD')
    }
    const first = add(0, 'first half')
    const last = add(500, 'second half')
    write(root, 'c.txt', 'c\n', 'after the view')
    let page = await worker.request('review.snapshot', { root, view: { from, to: last } })
    assert.ok(page.next)
    assert.deepEqual(page.view?.hashes, [last, first])
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1_000_000)
    const files = [...page.files]
    while (page.next) {
      page = await worker.request('review.snapshot', { root, cursor: page.next })
      assert.equal(page.view, undefined)
      files.push(...page.files)
    }
    assert.equal(files.length, 1000)
    assert.ok(files.every(f => f.from === from && f.to === last))
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('drafts.place in a view hides a draft typed on a newer version', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    const from = feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    const B = write(root, 'b.txt', 'b\n', 'add b')
    const anchor = { path: 'a.txt', side: 'new' as const, rev: B, blob: git(root, 'rev-parse', `${B}:a.txt`), start: { line: 3, col: 0 }, end: { line: 3, col: 1 } }
    const [newer, own] = await worker.request('drafts.place', { root, branch: 'feature', head: B, view: { from, to: A }, anchors: [
      { anchor, branch: 'feature', version: B },
      { anchor: { ...anchor, rev: A }, branch: 'feature', version: A }
    ] })
    assert.deepEqual(newer, { branch: 'feature' })
    assert.deepEqual([own.path, own.at?.rev, own.at?.start.line], ['a.txt', A, 3])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the review tab shows a view and keeps its page when the branch grows', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    const A = write(root, 'a.txt', SIX, 'add a')
    const B = write(root, 'b.txt', 'b\n', 'add b')
    await worker.request('review.mode', { root, active: true })
    assert.deepEqual(await worker.request('review.diffOpen', { root, path: 'a.txt' }), { ok: true })
    assert.equal((await worker.request('review.diffOpen', { root, path: 'b.txt', from: A, to: A, view: { from: A, to: B } })).ok, false)
    assert.deepEqual(await worker.request('review.diffRefresh', { root, view: { from: A, to: B } }), { ok: true })
    const shown = await worker.request('diff.state', { root })
    assert.deepEqual(shown?.files.map(f => f.path), ['b.txt'])
    assert.deepEqual(shown?.view, { from: A, to: B, hashes: [B], subject: 'add b', count: 1 })
    const E = write(root, 'c.txt', 'c\n', 'add c')
    await worker.request('review.diffRefresh', { root, view: { from: A, to: B } })
    let state = await worker.request('diff.state', { root })
    assert.deepEqual([state?.open, state?.head, state?.view?.to], [shown?.open, E, B])
    // Coming back from another branch shows this branch's view, not the other branch's tab.
    git(root, 'switch', '-qc', 'other')
    write(root, 'd.txt', 'd\n', 'add d')
    await worker.request('review.diffRefresh', { root })
    assert.equal((await worker.request('diff.state', { root }))?.branch, 'other')
    git(root, 'switch', '-q', 'feature')
    await worker.request('review.diffRefresh', { root, view: { from: A, to: B } })
    state = await worker.request('diff.state', { root })
    assert.deepEqual([state?.branch, state?.head, state?.files.map(f => f.path), state?.view?.to], ['feature', E, ['b.txt'], B])
    // Leaving the review and coming back finds the view.
    await worker.request('review.mode', { root, active: false })
    await worker.request('review.mode', { root, active: true })
    assert.deepEqual([(await worker.request('diff.state', { root }))?.view?.to], [B])
    // The whole branch keeps the file; another view without it starts at its first file.
    await worker.request('review.diffRefresh', { root, view: null })
    state = await worker.request('diff.state', { root })
    assert.deepEqual([state?.view, state?.files[state.index].path, state?.files.length], [undefined, 'b.txt', 3])
    await worker.request('review.diffRefresh', { root, view: { from: B, to: E } })
    state = await worker.request('diff.state', { root })
    assert.deepEqual([state?.view?.to, state?.files[state.index].path, state?.reason], [E, 'c.txt', undefined])
    // A view whose commit left the branch gives the whole branch.
    git(root, 'commit', '-q', '--amend', '-m', 'add c again')
    assert.equal((await worker.request('review.diffOpen', { root, path: 'c.txt', from: B, to: E, view: { from: B, to: E } })).ok, false)
    await worker.request('review.diffRefresh', { root, view: { from: B, to: E } })
    state = await worker.request('diff.state', { root })
    assert.deepEqual([state?.view, state?.files.length], [undefined, 3])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('review.whole drops the view and opens the thread in the whole branch', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  try {
    feature(root)
    await worker.request('review.mode', { root, active: true })
    const A = write(root, 'a.txt', SIX, 'add a')
    const B = write(root, 'b.txt', 'b\n', 'add b')
    const added = await worker.request('notes.add', { root, branch: 'feature', head: B, draft: noteOn(root, B, 'a.txt', 3) })
    assert.ok(added.ok && added.note)
    await worker.request('review.diffOpen', { root, path: 'b.txt', from: A, to: B, view: { from: A, to: B } })
    assert.equal((await worker.request('diff.state', { root }))?.view?.to, B)
    assert.deepEqual(await worker.request('review.whole', { root, id: added.note.id }), { ok: true })
    assert.deepEqual(worker.posts.filter(p => p.event === 'review.view'), [{ event: 'review.view', payload: { root, view: null } }])
    const state = await worker.request('diff.state', { root })
    assert.deepEqual([state?.view, state?.reveal, state?.files[state.index].path], [undefined, added.note.id, 'a.txt'])
    assert.equal((await worker.request('review.whole', { root, id: 'a'.repeat(12) })).ok, false)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})
