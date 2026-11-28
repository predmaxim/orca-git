import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// node:test's test: orca/testing's re-export is typed without options, and a test here skips on Windows (a #!/bin/sh git).
import { after, test } from 'node:test'
import { assert, mountWorker } from 'orca/testing'
import { t } from '../shared/i18n.ts'
import type { NoteSide, ReviewNote } from '../shared/protocol.ts'
import { createGit, timeoutFor } from './git.ts'
import * as main from './main.ts'
import { blobHunks, carryLines, parseHunks, placeNotes } from './notePlace.ts'
import { noteKey, notesKey } from './notes.ts'
import { readSelectionFiles } from './selection.ts'
import { host } from './testkit.ts'

const dirs: string[] = []
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })))

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

/** A fresh repository: `commit` writes the files given, stages everything and returns the new commit's hash. */
function repo() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-note-place-')))
  dirs.push(root)
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.name', 'Tester')
  sh(root, 'config', 'user.email', 'tester@example.com')
  sh(root, 'config', 'commit.gpgsign', 'false')
  sh(root, 'config', 'core.autocrlf', 'false')
  const commit = (message: string, files: Record<string, string>, ...flags: string[]) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
    sh(root, 'add', '-A')
    sh(root, 'commit', '-q', '-m', message, ...flags)
    return sh(root, 'rev-parse', 'HEAD')
  }
  const git = createGit(root)
  /** The files of the selection `hashes` at `path`, as the panel and the Diff tab get them. */
  const files = async (hashes: string[], path = 'a.txt') => (await readSelectionFiles(git, hashes)).filter((f) => f.path === path)
  return { root, git, commit, files, run: (...args: string[]) => sh(root, ...args), blob: (rev: string, path = 'a.txt') => sh(root, 'rev-parse', `${rev}:${path}`) }
}

const text = (...lines: string[]) => lines.map((line) => `${line}\n`).join('')
const SIX = ['a', 'b', 'c', 'd', 'e', 'f']

/** A stored note on lines `start..end` of `side` of a.txt, in `blob` at `rev`. */
const note = (id: string, side: NoteSide, blob: string, rev: string, start: number, end: number): ReviewNote => ({
  id, path: 'a.txt', side, blob, rev, start: { line: start, col: 0 }, end: { line: end, col: 1 }, quote: 'x', createdAt: 1,
  messages: [{ id: 'm1', author: 'user', body: 'why?', at: 1 }]
})
const at = (id: string, start: number, end: number) => ({ id, start: { line: start, col: 0 }, end: { line: end, col: 1 } })

test('parseHunks reads every hunk header, a count git leaves out being 1', () => {
  assert.deepEqual(parseHunks('@@ -3 +5 @@\n-c\n+C\n'), [[3, 1, 5, 1]])
  assert.deepEqual(parseHunks('@@ -0,0 +1,2 @@\n+x\n+y\n'), [[0, 0, 1, 2]])
  assert.deepEqual(parseHunks('@@ -7,2 +7,0 @@\n-g\n-h\n'), [[7, 2, 7, 0]])
  // A line of the file that reads like a header is a line of a hunk: it starts with its +, - or space.
  const diff = 'diff --git a/1 b/2\nindex 1..2 100644\n--- a/1\n+++ b/2\n@@ -1,0 +2 @@ fn\n+@@ -9 +9 @@\n@@ -4,2 +5,3 @@\n-d\n-e\n+D\n+E\n+F\n@@ -9 +10,0 @@\n-i\n'
  assert.deepEqual(parseHunks(diff), [[1, 0, 2, 1], [4, 2, 5, 3], [9, 1, 10, 0]])
  // git ends a line with LF only: a CR, U+2028 or U+2029 inside a changed line, before what reads like a header, starts no hunk.
  for (const end of ['\r', '\u2028', '\u2029']) assert.deepEqual(parseHunks(`@@ -5 +5 @@\n-5\n+x${end}@@ -1,0 +1,50 @@\n`), [[5, 1, 5, 1]])
})

test('carryLines moves lines past the hunks above them, and gives null when a hunk touches them', () => {
  // Two lines inserted at the top: 3-4 is 5-6.
  assert.deepEqual(carryLines([[0, 0, 1, 2]], 3, 4), { start: 5, end: 6 })
  // Line 3 changed.
  assert.equal(carryLines([[3, 1, 5, 1]], 3, 4), null)
  // A line inserted between 3 and 4.
  assert.equal(carryLines([[3, 0, 4, 1]], 3, 4), null)
  // A line inserted right after 4: neither inside nor above.
  assert.deepEqual(carryLines([[4, 0, 5, 1]], 3, 4), { start: 3, end: 4 })
  // Lines 1-2 deleted: 5-6 is 3-4.
  assert.deepEqual(carryLines([[1, 2, 1, 0]], 5, 6), { start: 3, end: 4 })
  // A change below moves nothing.
  assert.deepEqual(carryLines([[8, 1, 8, 3]], 3, 4), { start: 3, end: 4 })
})

test('an insertion above moves a note and does not outdate it', async () => {
  const { git, commit, files, blob } = repo()
  const a = commit('a', { 'a.txt': text(...SIX) })
  const b = commit('b', { 'other.txt': text('o') })
  const c = commit('c', { 'a.txt': text('x', 'y', ...SIX) })
  // The selection a..c: the file is added in a, and its new side is c's version.
  assert.deepEqual(await placeNotes(git, [note('n1', 'new', blob(a), a, 3, 4)], await files([a, b, c]), new Map()), [[at('n1', 5, 6)]])
})

test('a new-side note follows a rename in the diff shown', async () => {
  const { git, commit, files, blob, run } = repo()
  const a = commit('a', { 'a.txt': text(...SIX) })
  run('mv', 'a.txt', 'b.txt')
  const c = commit('c', { 'b.txt': text('x', ...SIX) })
  const [file] = await files([c], 'b.txt')
  assert.equal(file.oldPath, 'a.txt')
  assert.deepEqual(await placeNotes(git, [note('n1', 'new', blob(a), a, 3, 4)], [file], new Map()), [[at('n1', 4, 5)]])
})

test('a changed line outdates a new-side note and leaves an old-side note out', async () => {
  const { git, commit, files, blob } = repo()
  const a = commit('a', { 'a.txt': text(...SIX) })
  commit('b', { 'a.txt': text('a', 'b', 'C', 'd', 'e', 'f') })
  const c = commit('c', { 'a.txt': text('a', 'b', 'C', 'd', 'e', 'F') })
  const notes = [note('n1', 'new', blob(a), a, 3, 4), note('o1', 'old', blob(a), a, 3, 4), note('o2', 'old', blob(a), a, 5, 5)]
  // The file of c: its old side is b's version, where line 3 changed; its new side is c's, where line 3 changed too.
  assert.deepEqual(await placeNotes(git, notes, await files([c]), new Map()), [[{ id: 'n1', outdated: true }, at('o2', 5, 5)]])
})

test('a newer note is not carried to an older version', async () => {
  const { git, commit, files, blob } = repo()
  commit('a', { 'a.txt': text(...SIX) })
  const b = commit('b', { 'a.txt': text('x', ...SIX) })
  const c = commit('c', { 'a.txt': text('x', 'y', ...SIX) })
  // b is an ancestor of c: the version b shows is older than the note.
  assert.deepEqual(await placeNotes(git, [note('n1', 'new', blob(c), c, 3, 4)], await files([b]), new Map()), [[]])
  // merge-base only reads: killed after 60 s like every read.
  assert.equal(timeoutFor(['merge-base', '--is-ancestor', b, c]), 60_000)
})

test('a rewritten commit still carries its notes', async () => {
  const { git, commit, files, blob, run } = repo()
  const x = commit('x', { 'a.txt': text(...SIX) })
  const a = commit('a', { 'a.txt': text('a', 'B', 'c', 'd', 'e', 'f') })
  commit('b', { 'other.txt': text('o') })
  commit('fix', { 'a.txt': text('top', 'a', 'B', 'c', 'd', 'E', 'f') }, `--fixup=${a}`)
  run('-c', 'sequence.editor=:', 'rebase', '-q', '-i', '--autosquash', x)
  const rewritten = run('rev-parse', 'HEAD~1')
  // The note's commit is on no branch any more: not an ancestor of HEAD.
  assert.throws(() => run('merge-base', '--is-ancestor', a, 'HEAD'))
  // n3: a commit git does not know (collected after the rewrite) is carried all the same.
  const notes = [note('n1', 'new', blob(a), a, 3, 4), note('n2', 'new', blob(a), a, 5, 5), note('n3', 'new', blob(a), 'f'.repeat(40), 3, 4)]
  assert.deepEqual(await placeNotes(git, notes, await files([rewritten]), new Map()), [[at('n1', 4, 5), { id: 'n2', outdated: true }, at('n3', 4, 5)]])
})

test('user diff settings do not change the hunks', async () => {
  const { git, commit, files, blob, run } = repo()
  run('config', 'diff.interHunkContext', '3')
  const a = commit('a', { 'a.txt': text(...SIX), '.gitattributes': '* -diff\n' })
  const c = commit('c', { 'a.txt': text('a1', 'a2', 'b', 'c', 'd', 'E', 'f') })
  // As set, git would say the blobs are binary, and with --text merge the two hunks over the note's line 3.
  assert.match(run('diff', '-U0', blob(a), blob(c)), /^Binary files /m)
  assert.equal(run('diff', '-U0', '--text', blob(a), blob(c)).match(/^@@ /gm)?.length, 1)
  assert.deepEqual(await placeNotes(git, [note('n1', 'new', blob(a), a, 3, 3)], await files([c]), new Map()), [[at('n1', 4, 4)]])
})

test('GIT_DIFF_OPTS in the environment does not widen the hunks', async () => {
  const { root, commit, files, blob } = repo()
  const a = commit('a', { 'a.txt': text(...SIX) })
  const c = commit('c', { 'a.txt': text('a', 'b', 'c', 'D', 'e', 'f') })
  const [file] = await files([c])
  const before = process.env.GIT_DIFF_OPTS
  // git reads it over -U0: the hunk of line 4 would take in line 2 with its context.
  process.env.GIT_DIFF_OPTS = '--unified=3'
  try {
    assert.deepEqual(await placeNotes(createGit(root), [note('n1', 'new', blob(a), a, 2, 2)], [file], new Map()), [[at('n1', 2, 2)]])
  } finally {
    if (before === undefined) delete process.env.GIT_DIFF_OPTS
    else process.env.GIT_DIFF_OPTS = before
  }
})

test('a diff git was killed on is kept as none, and a refused one is not kept', { skip: process.platform === 'win32' }, async () => {
  const { root, commit, blob } = repo()
  const a = commit('a', { 'a.txt': text(...SIX) })
  const c = commit('c', { 'a.txt': text('x', ...SIX) })
  // A diff past the output cap or the time limit is killed the same way every time: blobs never change.
  const runs = join(root, '.git', 'diff-runs')
  const gitPath = join(root, '.git', 'killed-git')
  writeFileSync(gitPath, `#!/bin/sh\nfor a; do if [ "$a" = --inter-hunk-context=0 ]; then echo >> '${runs}'; kill -9 $$; fi; done\nexec git "$@"\n`)
  chmodSync(gitPath, 0o755)
  const killed = createGit(root, gitPath)
  const cache = new Map()
  assert.equal(await blobHunks(killed, blob(a), blob(c), cache), null)
  assert.equal(await blobHunks(killed, blob(a), blob(c), cache), null)
  assert.equal(readFileSync(runs, 'utf8'), '\n')
  // A blob git does not have may come with a fetch.
  assert.equal(await blobHunks(createGit(root), blob(a), 'f'.repeat(40), cache), null)
  assert.equal(cache.has(`${blob(a)}:${'f'.repeat(40)}`), false)
})

test('a file that became binary shows its notes neither carried nor outdated', async () => {
  const { git, commit, files, blob, run } = repo()
  const a = commit('a', { 'a.txt': text(...SIX) })
  const b = commit('b', { 'a.txt': text('a', 'b', 'c', 'd\0', 'e', 'f') })
  // git itself calls b's version binary; --text, which the hunks need, would compare it as text.
  assert.match(run('diff', a, b, '--', 'a.txt'), /^Binary files /m)
  // n1's lines are untouched and n2's changed: compared as text, n1 would be carried and n2 outdated.
  const notes = [note('n1', 'new', blob(a), a, 1, 2), note('n2', 'new', blob(a), a, 4, 4)]
  const cache = new Map()
  assert.deepEqual(await placeNotes(git, notes, await files([b]), cache), [[]])
  // A blob never changes, so the pair is kept and git runs once for it.
  assert.equal(cache.get(`${blob(a)}:${blob(b)}`), null)
})

test('notes.place carries a stored note to the files a frame sends, at most 100 at a time', async () => {
  const { root, commit, files, blob } = repo()
  const a = commit('a', { 'a.txt': text(...SIX) })
  const c = commit('c', { 'a.txt': text('x', 'y', ...SIX) })
  const stored = note('aaaaaaaaaaa1', 'new', blob(a), a, 3, 4)
  const storage: any = { [notesKey(root)]: { root, ids: [stored.id] }, [noteKey(root, stored.id)]: stored }
  const worker = await mountWorker(main, { host: host(root, {}, storage) })
  const [file] = await files([c])
  // A file without candidates (another path) is in the answer too, empty.
  assert.deepEqual(await worker.request('notes.place', { root, files: [file, { ...file, path: 'b.txt' }] }), { places: [[at(stored.id, 5, 6)], []] })
  const tooMany = t('notesPlaceTooMany', { count: 100 })
  await assert.rejects(worker.request('notes.place', { root, files: Array(101).fill(file) }), (error: unknown) => String(error).includes(tooMany))
  // A frame shows nothing of a refusal: the worker's log says it.
  assert.ok(worker.logs.some((line) => line === `notes not placed: ${tooMany}`))
  await worker.deactivate()
})

test('branch review carries current lines, restores the same thread, and outdates a deletion that returned', async () => {
  const { git, commit, files, blob } = repo()
  const base = commit('base', { 'a.txt': text('left', 'delete', 'right') })
  const a = commit('A', { 'a.txt': text('left', 'selected', 'right') })
  const kept = { ...note('n', 'new', blob(a), a, 2, 2), branch: 'main' }
  const removed = { ...note('d', 'old', blob(base), base, 2, 2), branch: 'main' }
  const project = async (to: string, versions: string[]) => {
    const { reviewThreads } = await import('./notePlace.ts')
    return reviewThreads(git, [kept, removed, { ...kept, id: 'other', branch: 'other' }], { branch: 'main', hashes: versions, files: await files(versions) }, new Map())
  }
  const b = commit('B', { 'a.txt': text('insert', 'left', 'selected', 'right') })
  const atB = await project(b, [a, b])
  assert.deepEqual(atB.notes.map((n) => [n.id, n.start.line, n.reviewPath]), [['n', 3, 'a.txt'], ['d', 2, 'a.txt']])
  const c = commit('C', { 'a.txt': text('insert', 'left', 'delete', 'right') })
  assert.deepEqual((await project(c, [a,b,c])).notes.map((n) => n.outdated), [true, true])
  const d = commit('D', { 'a.txt': text('insert', 'left', 'selected', 'right') })
  assert.deepEqual((await project(d, [a,b,c,d])).notes.map((n) => [n.id, n.start.line, n.outdated]), [['n',3,undefined], ['d',2,undefined]])
})

test('legacy attribution needs an in-range revision on one local branch; identical paths or shared commits do not establish ownership', async () => {
  const { git, commit, files, blob, run } = repo()
  const base = commit('base', { 'a.txt': text('base') })
  const a = commit('A', { 'a.txt': text('one') })
  const n = note('n', 'new', blob(a), a, 1, 1)
  const common = note('o', 'old', blob(base), base, 1, 1)
  const review = { branch: 'main', hashes: [a], files: await files([a]) }
  const { reviewThreads } = await import('./notePlace.ts')
  assert.deepEqual((await reviewThreads(git, [n,common], review, new Map())).notes.map((n) => n.id), ['n'])
  run('branch', 'other', a)
  assert.deepEqual((await reviewThreads(git, [n,common], review, new Map())).legacy.map((n) => n.id), ['n','o'])
})

test('old context remains live, and restoring just part of the selected deletion makes its thread outdated', async () => {
  const { git, commit, files, blob } = repo()
  const base = commit('common', { 'a.txt': text('context','drop one','drop two','tail') })
  const a = commit('remove lines', { 'a.txt': text('context','tail') })
  const original = { branch:'main', oldTarget:blob(a) }
  const context = { ...note('context','old',blob(base),base,1,1), ...original }
  const removal = { ...note('removed','old',blob(base),base,2,3), ...original }
  const mixed = { ...note('mixed','old',blob(base),base,1,2), ...original }
  const { reviewThreads } = await import('./notePlace.ts')
  const testScope = async (hashes: string[]) => (await reviewThreads(git,[context,removal,mixed],{branch:'main',hashes,files:await files(hashes)},new Map())).notes.map(n=>n.outdated)
  assert.deepEqual(await testScope([a]), [undefined,undefined,undefined])
  const b = commit('restore second', { 'a.txt': text('context','drop two','tail') })
  assert.deepEqual(await testScope([a,b]), [undefined,true,undefined])
  const c = commit('remove again', { 'a.txt': text('context','tail') })
  assert.deepEqual(await testScope([a,b,c]), [undefined,undefined,undefined])
})

test('draft attribution hides a unique foreign revision and leaves a shared base available for adoption', async () => {
  const {root,commit,run,blob} = repo()
  const base = commit('base',{'a.txt':'base'})
  run('update-ref','refs/remotes/origin/main',base)
  run('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
  const head = commit('mine',{'a.txt':'mine'})
  run('switch','-qc','other',base)
  const other = commit('their change',{'a.txt':'other'})
  run('switch','-q','main')
  const worker = await mountWorker(main,{host:host(root)})
  await worker.request('review.mode',{root,active:true})
  const anchor = (rev: string) => note('n','new',blob(rev),rev,1,1)
  const placed = await worker.request('drafts.place',{root,branch:'main',head,anchors:[{anchor:anchor(other)},{anchor:anchor(base)}]})
  assert.deepEqual(placed,[{branch:'other'},{}])
  await worker.deactivate()
})

test('inserting or removing an indistinguishable copy next to the selected line never picks one silently', async () => {
  const {git,commit,files,blob} = repo()
  commit('base',{'a.txt':'base'})
  const a = commit('A',{'a.txt':text('before','X','after')})
  const b = commit('B',{'a.txt':text('before','X','X','after')})
  const { reviewAnchor } = await import('./notePlace.ts')
  assert.equal(await reviewAnchor(git,note('n','new',blob(a),a,2,2),await files([a,b]),new Map()),null)
  const c = commit('C',{'a.txt':text('before','X','after')})
  assert.equal(await reviewAnchor(git,note('n','new',blob(b),b,2,2),await files([a,b,c]),new Map()),null)
})
