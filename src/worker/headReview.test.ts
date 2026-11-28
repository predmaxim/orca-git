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
