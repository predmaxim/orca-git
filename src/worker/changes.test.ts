import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { MAX_CHANGES } from '../shared/changes.ts'
import { t } from '../shared/i18n.ts'
import type { ChangesResult } from '../shared/protocol.ts'
import { commitChanges, parseStatus, readChanges, stageChanges } from './changes.ts'
import { createGit } from './git.ts'
import { readWorktreeDiff } from './selection.ts'
import { fixture } from './testkit.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (root: string, path: string, text: string) => writeFileSync(join(root, path), text)
/** `M one.txt all`: the rows as the section draws them. */
const rows = (changes: ChangesResult) => changes.files.map((f) => `${f.status} ${f.oldPath ? `${f.oldPath} > ` : ''}${f.path} ${f.staged}`)
const staged = (root: string) => sh(root, 'diff', '--cached', '--name-status', '--no-renames', '-z').split('\0').filter(Boolean)

test('each file is one row with its whole change and how much of it is in the index', async () => {
  const root = fixture()
  const git = createGit(root)
  assert.deepEqual(rows(await readChanges(git)), [])
  write(root, 'one.txt', 'one, staged')
  write(root, 'two.txt', 'two, staged')
  sh(root, 'add', '.')
  write(root, 'two.txt', 'two, edited after')
  rmSync(join(root, 'three.txt'))
  mkdirSync(join(root, 'new dir'))
  write(root, 'new dir/a.txt', 'a')
  write(root, 'new dir/b.txt', 'b')
  const changes = await readChanges(git)
  assert.deepEqual(rows(changes), ['M one.txt all', 'D three.txt none', 'M two.txt part', '? new dir/a.txt none', '? new dir/b.txt none'])
  assert.deepEqual([changes.total, changes.staged, changes.conflicts, changes.head], [5, 2, 0, sh(root, 'rev-parse', 'HEAD')])
})

test('a click puts all of a file into the index and takes it out again, and never touches the file', async () => {
  const root = fixture()
  const git = createGit(root)
  write(root, 'one.txt', 'staged')
  sh(root, 'add', '.')
  write(root, 'one.txt', 'edited after')
  write(root, 'new.txt', 'new')
  rmSync(join(root, 'two.txt'))
  await stageChanges(git, ['one.txt'], true)
  assert.deepEqual(rows(await readChanges(git)), ['M one.txt all', 'D two.txt none', '? new.txt none'])
  await stageChanges(git, null, true)
  assert.deepEqual(staged(root), ['A', 'new.txt', 'M', 'one.txt', 'D', 'two.txt'])
  assert.deepEqual(rows(await readChanges(git)), ['A new.txt all', 'M one.txt all', 'D two.txt all'])
  await stageChanges(git, null, false)
  assert.deepEqual(staged(root), [])
  assert.equal(readFileSync(join(root, 'one.txt'), 'utf8'), 'edited after')
  assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'new')
  // A path the status does not list is not touched, and is no failure: the file changed back meanwhile.
  await stageChanges(git, ['three.txt', '../outside'], true)
  assert.deepEqual(staged(root), [])
})

test('a rename in the index is one row, and goes out of it with both its paths', async () => {
  const root = fixture()
  const git = createGit(root)
  write(root, 'one.txt', 'a line long enough\n'.repeat(20))
  sh(root, 'commit', '-qam', 'long')
  renameSync(join(root, 'one.txt'), join(root, 'moved.txt'))
  await stageChanges(git, null, true)
  assert.deepEqual(rows(await readChanges(git)), ['R one.txt > moved.txt all'])
  await stageChanges(git, ['moved.txt'], false)
  assert.deepEqual(staged(root), [])
})

test('a file taken out of the index and still on the disk is one row', async () => {
  const root = fixture()
  sh(root, 'rm', '-q', '--cached', 'one.txt')
  assert.deepEqual(rows(await readChanges(createGit(root))), ['D one.txt part'])
  await stageChanges(createGit(root), ['one.txt'], true)
  assert.deepEqual(rows(await readChanges(createGit(root))), [])
})

test('a repository inside this one is neither listed nor added with all files', async () => {
  const root = fixture()
  const git = createGit(root)
  sh(root, 'worktree', 'add', '-q', join(root, 'agents', 'wt'), '-b', 'agent')
  write(root, 'agents/note.txt', 'x')
  assert.deepEqual(rows(await readChanges(git)), ['? agents/note.txt none'])
  await stageChanges(git, null, true)
  assert.deepEqual(staged(root), ['A', 'agents/note.txt'])
})

test('a path is taken as it is, whatever it holds', async () => {
  const names = ['-A', ':(top)x', '*.txt', 'a b"c\'.txt', 'два\nслова.txt', '[o]ne.txt']
  for (const name of names) {
    const root = fixture()
    const git = createGit(root)
    write(root, 'one.txt', 'changed too')
    write(root, name, 'x')
    await stageChanges(git, [name], true)
    assert.deepEqual(staged(root), ['A', name], name)
    assert.deepEqual((await readWorktreeDiff(git, null, name)).hunks.map((x) => x.lines.length > 0), [true], name)
    await stageChanges(git, [name], false)
    assert.deepEqual(staged(root), [], name)
    assert.ok(existsSync(join(root, name)))
  }
})

test('a file with a conflict comes first, stays out of all files, and holds the commit', async () => {
  const root = fixture()
  const git = createGit(root)
  sh(root, 'switch', '-qc', 'other', 'HEAD')
  write(root, 'two.txt', 'theirs')
  sh(root, 'commit', '-qam', 'theirs')
  sh(root, 'switch', '-q', 'main')
  write(root, 'two.txt', 'ours')
  sh(root, 'commit', '-qam', 'ours')
  assert.throws(() => sh(root, 'merge', 'other'))
  write(root, 'a.txt', 'new')
  await stageChanges(git, null, true)
  await stageChanges(git, ['two.txt'], true)
  const changes = await readChanges(git)
  assert.deepEqual(rows(changes), ['U two.txt conflict', 'A a.txt all'])
  assert.deepEqual(await commitChanges(git, 'merge', changes.stamp), { ok: false, message: t('changesConflicts') })
  // Resolved by hand, the commit ends the merge.
  write(root, 'two.txt', 'both')
  sh(root, 'add', 'two.txt')
  assert.equal((await commitChanges(git, 'merge', (await readChanges(git)).stamp)).ok, true)
  assert.equal(sh(root, 'rev-list', '--parents', '-n1', 'HEAD').split(' ').length, 3)
})

test('a commit holds the index, not a later edit, and its message as typed', async () => {
  const root = fixture()
  const git = createGit(root)
  sh(root, 'config', 'commit.cleanup', 'strip')
  write(root, 'one.txt', 'staged')
  sh(root, 'add', '.')
  write(root, 'one.txt', 'edited after')
  const { stamp } = await readChanges(git)
  const result = await commitChanges(git, 'Заголовок "x"\n\n# not a comment\nsecond line\n', stamp)
  assert.deepEqual(result, { ok: true, message: t('changesCommitted', { count: 1, hash: sh(root, 'rev-parse', 'HEAD').slice(0, 8) }) })
  assert.equal(sh(root, 'log', '-1', '--format=%B'), 'Заголовок "x"\n\n# not a comment\nsecond line')
  assert.equal(sh(root, 'show', 'HEAD:one.txt'), 'staged')
  assert.deepEqual(rows(await readChanges(git)), ['M one.txt none'])
})

test('nothing is committed when the index or HEAD is not the one of the list', async () => {
  const root = fixture()
  const git = createGit(root)
  const head = sh(root, 'rev-parse', 'HEAD')
  write(root, 'one.txt', 'mine')
  await stageChanges(git, null, true)
  const { stamp } = await readChanges(git)
  write(root, 'agent.txt', 'theirs')
  sh(root, 'add', 'agent.txt')
  assert.deepEqual(await commitChanges(git, 'mine', stamp), { ok: false, message: t('changesMoved'), moved: true })
  // The same paths with another content of one of them.
  sh(root, 'rm', '-q', '--cached', 'agent.txt')
  assert.equal((await readChanges(git)).stamp, stamp)
  write(root, 'one.txt', 'theirs')
  sh(root, 'add', 'one.txt')
  assert.equal((await commitChanges(git, 'mine', stamp)).moved, true)
  assert.equal(sh(root, 'rev-parse', 'HEAD'), head)
})

test('an empty index, a missing title and a hook that refuses commit nothing and say why', async () => {
  const root = fixture()
  const git = createGit(root)
  write(root, 'one.txt', 'x')
  assert.deepEqual(await commitChanges(git, 'x', (await readChanges(git)).stamp), { ok: false, message: t('changesNothing') })
  await stageChanges(git, null, true)
  const { stamp } = await readChanges(git)
  assert.deepEqual(await commitChanges(git, ' \n', stamp), { ok: false, message: t('changesNeedTitle') })
  if (process.platform === 'win32') return
  const hook = join(root, '.git', 'hooks', 'pre-commit')
  writeFileSync(hook, '#!/bin/sh\necho "lint: one.txt is bad" >&2\nexit 1\n')
  chmodSync(hook, 0o755)
  assert.deepEqual(await commitChanges(git, 'x', stamp), { ok: false, message: 'lint: one.txt is bad' })
  assert.equal((await readChanges(git)).staged, 1)
})

test('a file that became a folder is moved alone, not with what the folder holds', async () => {
  const root = fixture()
  const git = createGit(root)
  rmSync(join(root, 'one.txt'))
  mkdirSync(join(root, 'one.txt'))
  write(root, 'one.txt/secret', 'x')
  write(root, 'one.txt/b', 'b')
  await stageChanges(git, ['one.txt'], true)
  assert.deepEqual(staged(root), ['D', 'one.txt'])
  await stageChanges(git, ['one.txt'], false)
  assert.deepEqual(staged(root), [])
  // A file of the folder cannot be in the index next to the old file of its name: that one goes, as with git add.
  await stageChanges(git, ['one.txt/b'], true)
  assert.deepEqual(staged(root), ['D', 'one.txt', 'A', 'one.txt/b'])
  // Back in the index, the old file leaves no room there for the folder of its name.
  await stageChanges(git, ['one.txt'], false)
  assert.deepEqual(staged(root), [])
  await stageChanges(git, null, true)
  assert.deepEqual(staged(root), ['D', 'one.txt', 'A', 'one.txt/b', 'A', 'one.txt/secret'])
  await stageChanges(git, null, false)
  assert.deepEqual(staged(root), [])
})

test('taking a copy out of the index leaves the file it was copied from, whatever git is told to detect', async () => {
  const root = fixture()
  const git = createGit(root)
  sh(root, 'config', 'diff.renames', 'copies')
  const text = 'a line long enough\n'.repeat(20)
  write(root, 'one.txt', text)
  sh(root, 'commit', '-qam', 'long')
  write(root, 'one.txt', text + 'staged\n')
  write(root, 'copy.txt', text)
  sh(root, 'add', '.')
  write(root, 'one.txt', text + 'edited after\n')
  assert.deepEqual(rows(await readChanges(git)), ['A copy.txt all', 'M one.txt part'])
  await stageChanges(git, ['copy.txt'], false)
  assert.equal(sh(root, 'show', ':one.txt'), (text + 'staged').trim())
})

test('a name that is not UTF-8 stays outside, is told, and does not hold the other files', async () => {
  if (process.platform !== 'linux') return
  const root = fixture()
  const git = createGit(root)
  write(root, 'one.txt', 'edited')
  writeFileSync(Buffer.concat([Buffer.from(`${root}/bad`), Buffer.from([0xff])]), 'x')
  await assert.rejects(stageChanges(git, null, true), { message: t('changesBadName', { paths: 'bad\uFFFD' }) })
  assert.deepEqual(staged(root), ['M', 'one.txt'])
})

test('a file staged while the hooks ran goes with the commit, and the answer names it', async () => {
  if (process.platform === 'win32') return
  const root = fixture()
  const git = createGit(root)
  write(root, 'one.txt', 'mine')
  await stageChanges(git, null, true)
  const hook = join(root, '.git', 'hooks', 'pre-commit')
  writeFileSync(hook, '#!/bin/sh\necho theirs > agent.txt\nGIT_INDEX_FILE= ; unset GIT_INDEX_FILE\ngit add agent.txt\n')
  chmodSync(hook, 0o755)
  const result = await commitChanges(git, 'x', (await readChanges(git)).stamp)
  assert.deepEqual([result.ok, result.gitWarnings], [true, [t('changesExtra', { paths: 'agent.txt' })]])
  rmSync(hook)
  // The two paths of a rename are the user's own.
  renameSync(join(root, 'two.txt'), join(root, 'moved.txt'))
  await stageChanges(git, null, true)
  assert.equal((await commitChanges(git, 'y', (await readChanges(git)).stamp)).gitWarnings, undefined)
})

test('a stopped rebase refuses the commit and leaves the index', async () => {
  const root = fixture()
  const git = createGit(root)
  execFileSync('git', ['rebase', '-i', 'HEAD~1'], { cwd: root, env: { ...process.env, GIT_SEQUENCE_EDITOR: 'sed -i.bak s/^pick/edit/' }, stdio: 'ignore' })
  write(root, 'one.txt', 'x')
  await stageChanges(git, null, true)
  const head = sh(root, 'rev-parse', 'HEAD')
  assert.deepEqual(await commitChanges(git, 'x', (await readChanges(git)).stamp), { ok: false, message: t('opInProgress', { operation: 'rebase' }) })
  assert.deepEqual([sh(root, 'rev-parse', 'HEAD'), staged(root)], [head, ['M', 'one.txt']])
})

test('a repository without a commit stages, takes back and commits', async () => {
  const root = fixture()
  const git = createGit(root)
  sh(root, 'switch', '-q', '--orphan', 'fresh')
  write(root, 'a.txt', 'a')
  await stageChanges(git, null, true)
  write(root, 'a.txt', 'edited after')
  assert.deepEqual(rows(await readChanges(git)), ['A a.txt part'])
  await stageChanges(git, ['a.txt'], false)
  const changes = await readChanges(git)
  assert.deepEqual([rows(changes), changes.head], [['? a.txt none'], null])
  await stageChanges(git, null, true)
  assert.equal((await commitChanges(git, 'first', (await readChanges(git)).stamp)).ok, true)
  assert.equal(sh(root, 'rev-list', '--count', 'HEAD'), '1')
})

test('reading the list and a diff leaves the index file alone', async () => {
  const root = fixture()
  const git = createGit(root)
  write(root, 'one.txt', 'edited')
  // The same text with a new time: a plain status would note that in the index.
  write(root, 'two.txt', 'two')
  const before = statSync(join(root, '.git', 'index')).mtimeMs
  await readChanges(git)
  await readWorktreeDiff(git, sh(root, 'rev-parse', 'HEAD'), 'one.txt')
  assert.equal(statSync(join(root, '.git', 'index')).mtimeMs, before)
})

test('the diff of a file is all of its change, staged or not', async () => {
  const root = fixture()
  const git = createGit(root)
  const head = sh(root, 'rev-parse', 'HEAD')
  write(root, 'one.txt', 'staged')
  sh(root, 'add', '.')
  write(root, 'one.txt', 'edited after')
  const text = (diff: any) => diff.hunks.flatMap((x: any) => x.lines.map((l: any) => l.kind + l.text))
  assert.deepEqual(text(await readWorktreeDiff(git, head, 'one.txt')), ['-one', '+edited after'])
  write(root, 'new.txt', 'a\nb\n')
  assert.deepEqual(text(await readWorktreeDiff(git, null, 'new.txt')), ['+a', '+b'])
  // An untracked link shows where it points, not the file there.
  symlinkSync('/etc/hostname', join(root, 'link'))
  assert.deepEqual(text(await readWorktreeDiff(git, null, 'link')), ['+/etc/hostname'])
  symlinkSync(root, join(root, 'folder link'))
  assert.deepEqual(text(await readWorktreeDiff(git, null, 'folder link')), [`+${root}`])
  await assert.rejects(readWorktreeDiff(git, null, 'gone.txt'))
})

test('a long list is cut and still counts every file', () => {
  const { files } = parseStatus(Array.from({ length: MAX_CHANGES + 5 }, (_, i) => `? f${i}\0`).join(''))
  assert.equal(files.length, MAX_CHANGES + 5)
})
