import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { WORKTREE } from '../shared/changes.ts'
import type { DiffTabState, ReviewNote } from '../shared/protocol.ts'
import * as main from './main.ts'
import { reviewPaths } from './review.ts'
import { enableReview, fixture, host } from './testkit.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (root: string, path: string, text: string) => writeFileSync(join(root, path), text)
const lines = (n: number, change: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join('\n') + '\n'

/** The Diff tab on an uncommitted file, as the frame drives the worker. */
async function open(root: string, path: string, results: Record<string, unknown> = {}) {
  const worker = await mountWorker(main, { host: host(root, results) })
  assert.deepEqual(await worker.request('changes.open', { root, path }), { ok: true })
  const state = async () => (await worker.request('diff.state', { root })) as DiffTabState
  const { branch, head } = await state()
  const view = { from: head!, to: WORKTREE }
  const diff = async () => {
    const { files, index } = await state()
    return (await worker.request('range.diff', { root, ...files[index] } as any)) as any
  }
  const add = async (line: number, body: string, side: 'new' | 'old' = 'new', shown?: any) => {
    const { oldBlob, newBlob } = shown ?? (await diff())
    const draft = { path, side, blob: side === 'new' ? newBlob : oldBlob, rev: head!, ...(side === 'old' ? { oldTarget: newBlob ?? null } : {}), start: { line, col: 0 }, end: { line, col: 4 }, quote: 'line', body }
    return (await worker.request('notes.add', { root, draft, branch, head, view })) as { ok: boolean; note?: ReviewNote; reason?: string }
  }
  const list = async () => ((await worker.request('notes.review', { root, branch: branch!, head: head!, view })) as { notes: ReviewNote[] }).notes
  const places = async () => (await list()).map((n) => `${n.messages[0].body} ${n.outdated ? 'outdated' : `${n.reviewPath}:${n.start.line}`}`)
  return { worker, state, diff, add, list, places, branch: branch!, head: head!, view }
}

test('a note on an uncommitted file needs no review mode, follows the file and then the commit', async () => {
  const root = fixture()
  write(root, 'one.txt', lines(9))
  sh(root, 'commit', '-qam', 'nine lines')
  write(root, 'one.txt', lines(9, { 5: 'mine' }))
  const tab = await open(root, 'one.txt')
  assert.equal(((await tab.worker.request('review.mode', { root })) as any).active, false)
  assert.equal((await tab.add(5, 'why?')).ok, true)
  assert.equal((await tab.add(5, 'gone?', 'old')).ok, true)
  assert.deepEqual(await tab.places(), ['why? one.txt:5', 'gone? one.txt:5'])
  assert.deepEqual(await tab.worker.request('changes.notes', { root }), { 'one.txt': 2 })
  // Lines above move it, a change of its own line makes it outdated, in the uncommitted files still.
  write(root, 'one.txt', 'new first\n' + lines(9, { 5: 'mine' }))
  assert.deepEqual((await tab.places())[0], 'why? one.txt:6')
  write(root, 'one.txt', lines(9, { 5: 'mine, changed' }))
  assert.deepEqual((await tab.places())[0], 'why? outdated')
  // Back, and committed: the uncommitted files let it go, and the review of the branch has it.
  write(root, 'one.txt', lines(9, { 5: 'mine' }))
  await enableReview(tab.worker, root)
  const review = async () => {
    const snapshot = (await tab.worker.request('review.snapshot', { root })) as any
    return ((await tab.worker.request('notes.review', { root, branch: snapshot.branch, head: snapshot.head })) as { notes: ReviewNote[] }).notes.map((n) => `${n.messages[0].body} ${n.outdated ? 'outdated' : `${n.reviewPath}:${n.start.line}`}`)
  }
  assert.deepEqual(await review(), [], 'not committed, not outdated: the review leaves it to the Changes section')
  sh(root, 'commit', '-qam', 'mine')
  assert.deepEqual(await review(), ['why? one.txt:5', 'gone? outdated'])
  write(root, 'two.txt', 'x')
  assert.deepEqual(await tab.places(), [])
})

test('a note on a new file, and one on a version the file has left since the tab read it', async () => {
  const root = fixture()
  write(root, 'new.txt', lines(5))
  const tab = await open(root, 'new.txt')
  const shown = await tab.diff()
  write(root, 'new.txt', 'added above\n' + lines(5))
  assert.equal((await tab.add(3, 'about line 3', 'new', shown)).ok, true)
  assert.deepEqual(await tab.places(), ['about line 3 new.txt:4'])
  // A version git was never given cannot be carried: refused.
  assert.equal((await tab.add(3, 'x', 'new', { newBlob: 'e'.repeat(40) })).ok, false)
})

test('a reply, a resolve and a delete of such a note need no review either', async () => {
  const root = fixture()
  write(root, 'one.txt', 'edited\n')
  const tab = await open(root, 'one.txt')
  const { note } = await tab.add(1, 'why?')
  const at = { root, id: note!.id }
  assert.equal(((await tab.worker.request('notes.reply', { ...at, body: 'and?' })) as any).ok, true)
  assert.equal(((await tab.worker.request('notes.resolve', { ...at, resolved: true })) as any).ok, true)
  assert.deepEqual(await tab.worker.request('changes.notes', { root }), {})
  assert.equal(((await tab.worker.request('notes.delete', { root, ids: [note!.id], branch: tab.branch, head: tab.head })) as any).ok, true)
  assert.deepEqual(await tab.list(), [])
})

test('a draft typed on an uncommitted file is placed after the file has moved under it', async () => {
  const root = fixture()
  write(root, 'one.txt', lines(5))
  const tab = await open(root, 'one.txt')
  const { newBlob } = await tab.diff()
  write(root, 'one.txt', 'above\n' + lines(5))
  const anchor = { path: 'one.txt', side: 'new' as const, blob: newBlob, rev: tab.head, start: { line: 2, col: 0 }, end: { line: 2, col: 4 } }
  const [place] = (await tab.worker.request('drafts.place', { root, branch: tab.branch, head: tab.head, view: tab.view, anchors: [{ anchor, branch: tab.branch }] })) as any[]
  assert.deepEqual([place.path, place.at.start.line, place.at.rev, place.at.blob], ['one.txt', 3, tab.head, sh(root, 'hash-object', 'one.txt')])
})

test('the agent is told that the code is not committed, and after a change of its lines which version the note was about', async () => {
  const root = fixture()
  write(root, 'one.txt', lines(9))
  sh(root, 'commit', '-qam', 'nine lines')
  write(root, 'one.txt', lines(9, { 5: 'mine' }))
  const tab = await open(root, 'one.txt', { 'agent.launch': { terminalId: 't-1' } })
  const { note } = await tab.add(5, 'why?')
  write(root, 'one.txt', 'above\n' + lines(9, { 5: 'mine' }))
  const send = async (id: string) => {
    const sent = (await tab.worker.request('notes.send', { root, ids: [id], agent: 'claude', branch: tab.branch, head: tab.head, working: true, outdated: true })) as any
    assert.equal(sent.ok, true, sent.reason)
    return readFileSync(reviewPaths(root, sent.review).notes, 'utf8')
  }
  const text = await send(note!.id)
  assert.ok(text.includes('Lines: 6-6, new side, in the working copy, not committed yet\nSelected:'), text)
  const { note: late } = await tab.add(6, 'and this?')
  write(root, 'one.txt', 'above\n' + lines(9, { 5: 'other' }))
  const outdated = await send(late!.id)
  assert.ok(outdated.includes(`Lines: 6-6, new side, as of a version never committed (git show ${late!.blob})\nOutdated: the code at these lines changed after the note was written; compare with the current file before acting.`), outdated)
  assert.ok(sh(root, 'show', late!.blob).includes('mine'))
})

test('a note of another branch stays out, and the tab of a branch left behind is refused', async () => {
  const root = fixture()
  write(root, 'one.txt', 'edited\n')
  const tab = await open(root, 'one.txt')
  await tab.add(1, 'why?')
  sh(root, 'switch', '-qc', 'other')
  await assert.rejects(tab.list())
  assert.deepEqual(await tab.worker.request('changes.notes', { root }), {})
  sh(root, 'switch', '-q', 'main')
  assert.deepEqual(await tab.places(), ['why? one.txt:1'])
})
