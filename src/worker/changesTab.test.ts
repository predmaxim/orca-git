import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { WORKTREE } from '../shared/changes.ts'
import { t } from '../shared/i18n.ts'
import type { DiffTabState } from '../shared/protocol.ts'
import * as main from './main.ts'
import { enableReview, fixture, host } from './testkit.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (root: string, path: string, text: string) => writeFileSync(join(root, path), text)
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((done) => setTimeout(done, 30))
}
const status = { workspaceId: null, paneKey: 'p', receivedAt: 1 } as const

test('an uncommitted file opens in the Diff tab against the working copy, and a new worker shows it again', async () => {
  const root = fixture()
  write(root, 'one.txt', 'edited')
  write(root, 'new.txt', 'new')
  const h = host(root)
  let worker = await mountWorker(main, { host: h })
  assert.deepEqual(await worker.request('changes.open', { root, path: 'three.txt' }), { ok: false, reason: t('changesGone') })
  assert.equal(h.callsOf('editor.open').length, 0)
  assert.deepEqual(await worker.request('changes.open', { root, path: 'one.txt' }), { ok: true })
  assert.equal(h.callsOf('editor.open').length, 1)
  assert.ok(worker.posts.some((p) => p.event === 'diff.current' && (p.payload as any).path === 'one.txt' && (p.payload as any).working === true))
  const state = (await worker.request('diff.state', { root })) as DiffTabState
  const head = sh(root, 'rev-parse', 'HEAD')
  assert.deepEqual([state.working, state.index, state.files], [true, 0, [
    { status: 'M', path: 'one.txt', from: head, to: WORKTREE },
    { status: 'A', path: 'new.txt', from: null, to: WORKTREE }
  ]])
  for (const [i, line] of [[0, '-one\n+edited'], [1, '+new']] as const) {
    const diff = (await worker.request('range.diff', { root, ...state.files[i] } as any)) as any
    assert.equal(diff.hunks[0].text, line)
  }
  assert.deepEqual(await worker.request('diff.index', { root, index: 1, open: state.open }), { ok: true })
  await worker.deactivate()
  worker = await mountWorker(main, { host: h })
  const again = (await worker.request('diff.state', { root })) as DiffTabState
  assert.deepEqual([again.working, again.index, again.open], [true, 1, state.open])
  assert.deepEqual(worker.refusals, [])
})

test('with folders shown, the Diff tab goes through the files in the order of their tree, also after a new worker', async () => {
  const root = fixture()
  write(root, 'one.txt', 'edited')
  mkdirSync(join(root, 'src/deep'), { recursive: true })
  for (const path of ['a.txt', 'src/z.txt', 'src/deep/b.txt']) write(root, path, 'new')
  const h = host(root)
  let worker = await mountWorker(main, { host: h })
  const shown = async () => {
    const { files, index } = (await worker.request('diff.state', { root })) as DiffTabState
    return [index, ...files.map((file) => file.path)]
  }
  await worker.request('changes.open', { root, path: 'src/z.txt' })
  assert.deepEqual(await shown(), [3, 'one.txt', 'a.txt', 'src/deep/b.txt', 'src/z.txt'])
  await worker.request('changes.open', { root, path: 'src/z.txt', folders: true })
  assert.deepEqual(await shown(), [1, 'src/deep/b.txt', 'src/z.txt', 'a.txt', 'one.txt'])
  await worker.request('diff.index', { root, index: 2 })
  await worker.deactivate()
  worker = await mountWorker(main, { host: h })
  assert.deepEqual(await shown(), [2, 'src/deep/b.txt', 'src/z.txt', 'a.txt', 'one.txt'])
})

test('the Diff tab follows the list: a committed file gives its place to the next, and no file says so', async () => {
  const root = fixture()
  for (const name of ['one', 'two', 'three']) write(root, `${name}.txt`, 'edited')
  const worker = await mountWorker(main, { host: host(root) })
  await worker.request('changes.open', { root, path: 'three.txt' })
  const shown = async () => {
    const { files, index, reason } = (await worker.request('diff.state', { root })) as DiffTabState
    return [files[index]?.path, files.length, reason]
  }
  assert.deepEqual(await shown(), ['three.txt', 3, undefined])
  sh(root, 'commit', '-qm', 'x', 'three.txt')
  assert.deepEqual(await shown(), ['two.txt', 2, undefined])
  sh(root, 'commit', '-qam', 'y')
  assert.deepEqual(await shown(), [undefined, 0, t('changesNone')])
})

test('the last click wins the Diff tab, whichever git answers first', async () => {
  const root = fixture()
  write(root, 'one.txt', 'edited')
  const worker = await mountWorker(main, { host: host(root) })
  const head = sh(root, 'rev-parse', 'HEAD')
  const commit = () => worker.request('diff.open', { root, hashes: [head], path: 'three.txt', to: head })
  const file = () => worker.request('changes.open', { root, path: 'one.txt' })
  const working = async () => ((await worker.request('diff.state', { root })) as DiffTabState).working
  for (let i = 0; i < 5; i++) {
    await Promise.all([file(), commit()])
    assert.equal(await working(), undefined)
    await Promise.all([commit(), file()])
    assert.equal(await working(), true)
  }
})

test('a step in the Diff tab goes by the file, when the list has changed under it', async () => {
  const root = fixture()
  for (const name of ['one', 'two', 'three']) write(root, `${name}.txt`, 'edited')
  const worker = await mountWorker(main, { host: host(root) })
  await worker.request('changes.open', { root, path: 'one.txt' })
  const state = (await worker.request('diff.state', { root })) as DiffTabState
  assert.deepEqual(state.files.map((f) => f.path), ['one.txt', 'three.txt', 'two.txt'])
  write(root, 'one.txt', 'one')
  assert.deepEqual(await worker.request('diff.index', { root, index: 1, open: state.open, path: 'three.txt' }), { ok: true })
  const now = (await worker.request('diff.state', { root })) as DiffTabState
  assert.equal(now.files[now.index].path, 'three.txt')
})

test('a commit opened from the log, a review and its switch take the Diff tab from the working copy', async () => {
  const root = fixture()
  write(root, 'one.txt', 'edited')
  const worker = await mountWorker(main, { host: host(root) })
  const working = async () => ((await worker.request('diff.state', { root })) as DiffTabState | null)?.working
  const head = sh(root, 'rev-parse', 'HEAD')
  await worker.request('changes.open', { root, path: 'one.txt' })
  assert.equal(await working(), true)
  assert.deepEqual(await worker.request('diff.open', { root, hashes: [head], path: 'three.txt', to: head }), { ok: true })
  assert.equal(await working(), undefined)
  await worker.request('changes.open', { root, path: 'one.txt' })
  await enableReview(worker, root)
  assert.equal(await working(), undefined)
  // A commit while the review is on refreshes the review behind the working copy, which stays in front.
  await worker.request('changes.open', { root, path: 'one.txt' })
  await worker.request('review.diffRefresh', { root })
  assert.equal(await working(), true)
  await worker.request('review.diffOpen', { root, path: 'three.txt' })
  assert.equal(await working(), undefined)
})

test('staging answers the new list, a commit reads the log again, and both tell the panels', async () => {
  const root = fixture()
  write(root, 'one.txt', 'edited')
  const worker = await mountWorker(main, { host: host(root) })
  const posted = (event: string) => worker.posts.filter((p) => p.event === event && (p.payload as any).root === root).length
  const staged = (await worker.request('changes.stage', { root, paths: ['one.txt'], on: true })) as any
  assert.deepEqual([staged.ok, staged.changes.staged, posted('changes.changed'), posted('repo.changed')], [true, 1, 1, 0])
  assert.equal(((await worker.request('changes.stage', { root, paths: [], on: true })) as any).ok, false)
  const moved = (await worker.request('changes.commit', { root, message: 'x', stamp: 'other' })) as any
  assert.deepEqual([moved.ok, moved.moved, posted('repo.changed')], [false, true, 0])
  const done = (await worker.request('changes.commit', { root, message: 'x', stamp: staged.changes.stamp })) as any
  assert.deepEqual([done.ok, posted('repo.changed'), sh(root, 'log', '-1', '--format=%s')], [true, 1, 'x'])
  // A frame made anew while the hooks ran has the text in its form: the event tells it that the text is done with.
  assert.ok(worker.posts.some((p) => p.event === 'changes.committed' && (p.payload as any).message === 'x'))
})

test('the index of this worktree and an agent that stops ask for a new list; another worktree does not', async () => {
  const root = fixture()
  mkdirSync(join(root, 'agents'))
  const other = join(root, 'agents', 'wt')
  sh(root, 'worktree', 'add', '-q', other, '-b', 'agent')
  const worker = await mountWorker(main, { host: host(root), events: ['agent.status.changed'] })
  await worker.request('repo.watch', { root })
  const count = (event: string) => worker.posts.filter((p) => p.event === event).length
  // What creating the worktree still had to say.
  await new Promise((done) => setTimeout(done, 700))
  const [changes, repo] = [count('changes.changed'), count('repo.changed')]
  write(other, 'one.txt', 'agent')
  sh(other, 'add', '.')
  await new Promise((done) => setTimeout(done, 700))
  assert.deepEqual([count('changes.changed'), count('repo.changed')], [changes, repo])
  write(root, 'one.txt', 'mine')
  sh(root, 'add', 'one.txt')
  await until(() => count('changes.changed') > changes)
  assert.deepEqual([count('changes.changed'), count('repo.changed')], [changes + 1, repo])
  await worker.emit('agent.status.changed', { ...status, state: 'working' })
  assert.equal(count('changes.changed'), changes + 1)
  await worker.emit('agent.status.changed', { ...status, state: 'done' })
  assert.equal(count('changes.changed'), changes + 2)
  await worker.deactivate()
  rmSync(other, { recursive: true, force: true })
})
