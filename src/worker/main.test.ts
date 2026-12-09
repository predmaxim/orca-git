import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './main.ts'
import { focusedWorkspace, matchWorkspace } from './repo.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function fixture(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-worker-')))
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.name', 'Tester')
  sh(root, 'config', 'user.email', 'tester@example.com')
  sh(root, 'config', 'core.autocrlf', 'false')
  for (const name of ['one', 'two', 'three']) {
    writeFileSync(join(root, `${name}.txt`), name)
    sh(root, 'add', '.')
    sh(root, 'commit', '-qm', name)
  }
  return root
}

/** What the worker posts when it starts, so a panel drops what it waited for from the one before. */
const started = { event: 'worker.started', payload: {} }

function host(root: string, settings: Record<string, string> = {}, results: Record<string, unknown> = {}) {
  return mockHost({
    settings,
    results: {
      'workspace.readContext': { branch: 'main', displayName: 'demo', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'remote', kind: 'worktree', name: 'demo', path: '/nowhere/demo', branch: 'main', hostId: 'ssh-1' },
          { id: 'wt-1', kind: 'worktree', name: 'demo', path: root, branch: 'refs/heads/main', hostId: null }
        ],
        truncated: false
      },
      'editor.open': { opened: true },
      ...results
    }
  })
}

test('resolves the focused workspace, pages the log and runs an action', async () => {
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const resolved = await worker.request('repo.resolve', {})
    assert.equal(resolved.ok, true)
    assert.equal(resolved.ok && resolved.repo.root, root)
    assert.equal(resolved.ok && resolved.repo.workspaceId, 'wt-1')
    assert.equal(resolved.ok && resolved.repo.head.branch, 'main')

    const page = await worker.request('log.page', { root, filter: {}, skip: 0, limit: 2 })
    assert.deepEqual(page.commits.map((c: { subject: string }) => c.subject), ['three', 'two'])
    assert.equal(page.hasMore, true)

    const [newest, middle] = page.commits
    assert.deepEqual(worker.posts[0], started)
    // An action on the current branch needs the HEAD its confirmation showed: without it nothing runs.
    const unbound = await worker.request('action.run', { root, action: { kind: 'drop', hashes: [middle.hash] } })
    assert.equal(unbound.ok, false)
    assert.equal(sh(root, 'rev-parse', 'HEAD'), newest.hash)
    const run = await worker.request('action.run', { root, action: { kind: 'drop', hashes: [middle.hash] }, expectHead: newest.hash, id: 'request-1' })
    assert.equal(run.ok, true, run.message)
    assert.equal(run.previousHead, newest.hash)
    // A panel that stopped waiting gets the result from the last post.
    assert.deepEqual(worker.posts.slice(-2), [{ event: 'repo.changed', payload: { root } }, { event: 'action.done', payload: { root, id: 'request-1', result: run } }])

    await assert.rejects(worker.request('log.page', { root: tmpdir(), filter: {}, skip: 0 }))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('locating a saved selection counts only the filtered log and skips vanished hashes', async () => {
  const root = fixture()
  try {
    const worker = await mountWorker(main, { host: host(root) })
    const [head, middle, oldest] = sh(root, 'rev-list', 'HEAD').split('\n')
    const missing = 'f'.repeat(40)
    const locate = (hashes: string[], skip = 0, filter = {}) => worker.request('log.selectionDepth', { root, filter, hashes, skip })
    assert.equal(await locate([head, oldest, missing], 1), 3)
    assert.equal(await locate([head, missing], 1), 1)
    assert.equal(await locate([middle, missing], 0, { paths: ['two.txt'] }), 1)
    assert.equal(await locate([oldest], 0, { paths: ['two.txt'] }), 0)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('action.run and branch.run check the HEAD the dialog showed and make the backup first', async () => {
  const root = fixture()
  try {
    const worker = await mountWorker(main, { host: host(root) })
    const [head, parent] = sh(root, 'rev-list', '-2', 'HEAD').split('\n')
    const name = 'backup/main-20261110-1432'
    const stale = await worker.request('action.run', { root, action: { kind: 'drop', hashes: [head] }, expectHead: parent, backup: { kind: 'branch', name, target: parent } })
    assert.equal(stale.ok, false)
    // Not "while the dialog was open": an Undo button has no dialog.
    assert.match(stale.message, /HEAD has moved since this action was offered/)
    const stuck = await worker.request('branch.run', { root, action: { kind: 'rebaseOnto', name: 'refs/heads/main', tip: head }, expectHead: parent })
    assert.equal(stuck.ok, false)
    // A checkout moves HEAD: it too needs the HEAD the menu showed.
    const unbound = await worker.request('action.run', { root, action: { kind: 'checkout', target: parent, detach: true } })
    assert.equal(unbound.ok, false)
    // A stash goes only with a hard reset.
    const stashed = await worker.request('action.run', { root, action: { kind: 'drop', hashes: [head] }, expectHead: head, backup: { kind: 'branch', name, target: head, stash: true } })
    assert.equal(stashed.ok, false)
    assert.deepEqual(await worker.request('backup.check', { root, kind: 'branch', name }), { ok: true })
    assert.deepEqual(await worker.request('reset.check', { root, target: parent }), { dirty: false, overwritten: [], repositories: [] })
    assert.equal(sh(root, 'rev-parse', 'HEAD'), head)
    assert.equal(sh(root, 'for-each-ref', 'refs/heads/backup'), '')
    const run = await worker.request('action.run', { root, action: { kind: 'drop', hashes: [head] }, expectHead: head, backup: { kind: 'branch', name, target: head } })
    assert.equal(run.ok, true, run.message)
    assert.equal(run.backup, name)
    assert.equal(sh(root, 'rev-parse', name), head)
    const deleted = await worker.request('backup.delete', { root, action: { kind: 'deleteBackup', ref: 'branch', name, hash: head } })
    assert.equal(deleted.ok, true, deleted.message)
    assert.equal(sh(root, 'for-each-ref', 'refs/heads/backup'), '')
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a flag that gates a check counts only as true: checkout: 1 makes the branch alone, overwrite: 1 keeps the file', async () => {
  const root = fixture()
  try {
    const worker = await mountWorker(main, { host: host(root) })
    const [head, parent] = sh(root, 'rev-list', '-2', 'HEAD').split('\n')
    // Checked out, the branch would need the HEAD the dialog showed; this request sends none.
    const loose = await worker.request('action.run', { root, action: { kind: 'branch', hash: parent, name: 'loose', checkout: 1 as any } })
    assert.equal(loose.ok, true, loose.message)
    assert.equal(sh(root, 'symbolic-ref', '--short', 'HEAD'), 'main')
    assert.equal(sh(root, 'rev-parse', 'HEAD'), head)
    writeFileSync(join(root, 'mine.patch'), 'mine\n')
    const kept = await worker.request('patch.create', { root, hashes: [head], path: 'mine.patch', overwrite: 1 as any })
    assert.equal(!kept.ok && kept.exists, true)
    assert.equal(readFileSync(join(root, 'mine.patch'), 'utf8'), 'mine\n')
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('with git older than 2.31 the panel reads the repository but changes nothing, not even a backup', async () => {
  const root = fixture()
  const bin = mkdtempSync(join(tmpdir(), 'git-log-old-git-'))
  try {
    // git 2.30 as far as its version goes: older than the panel supports.
    const gitPath = join(bin, 'git')
    writeFileSync(gitPath, '#!/bin/sh\nfor a; do last=$a; done\nif [ "$last" = version ]; then echo "git version 2.30.6"; exit 0; fi\nexec git "$@"\n')
    chmodSync(gitPath, 0o755)
    const worker = await mountWorker(main, { host: host(root, { gitPath }) })
    const head = sh(root, 'rev-parse', 'HEAD')
    const page = await worker.request('log.page', { root, filter: {}, skip: 0, limit: 5 })
    assert.equal(page.commits.length, 3)
    const backup = { kind: 'branch' as const, name: 'backup/main-old-git', target: head }
    const drop = await worker.request('action.run', { root, action: { kind: 'drop', hashes: [head] }, backup })
    assert.equal(drop.ok, false)
    assert.match(drop.message, /git 2\.30\.6 is too old .* git 2\.31 or later/)
    const rename = await worker.request('branch.run', { root, action: { kind: 'rename', name: 'main', newName: 'other' } })
    assert.equal(rename.ok, false)
    assert.equal(sh(root, 'rev-parse', 'HEAD'), head)
    assert.equal(sh(root, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main')
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    rmSync(bin, { recursive: true, force: true })
  }
})

test('a workspace that only exists on a remote host is reported as unsupported', async () => {
  const worker = await mountWorker(main, {
    host: mockHost({
      results: {
        'workspace.readContext': { branch: 'main', displayName: 'demo', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'r', kind: 'worktree', name: 'demo', path: '/home/me/demo', branch: 'main', hostId: 'ssh-1' }],
          truncated: false
        }
      }
    })
  })
  const resolved = await worker.request('repo.resolve', {})
  assert.equal(resolved.ok, false)
  assert.match(resolved.ok ? '' : resolved.reason, /Remote workspaces/)
  await worker.deactivate()
})

test('a host that names the focused workspace picks it among same-named ones, whatever was picked before', async () => {
  const a = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-a-')))
  const b = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-b-')))
  try {
    const workspaces = [
      { id: 'wt-a', kind: 'worktree', name: 'main', path: a, branch: 'main', hostId: null },
      { id: 'wt-b', kind: 'worktree', name: 'main', path: b, branch: 'main', hostId: null }
    ]
    // The installed test kit checks results against host API 1.6, which has no workspaceId: a plain stand-in host instead.
    const focused = (workspaceId: string) => {
      const results: Record<string, unknown> = { 'workspace.readContext': { workspaceId, branch: 'main', displayName: 'main', terminals: [] }, 'workspace.list': { workspaces, truncated: false } }
      return focusedWorkspace({ host: { call: async (method: string) => results[method] } } as any)
    }
    // Without the id the second would get the first one's workspace: same name, same branch, no terminal to tell.
    assert.deepEqual(await focused('wt-a'), { id: 'wt-a', path: a })
    assert.deepEqual(await focused('wt-b'), { id: 'wt-b', path: b })
    assert.deepEqual(await focused('wt-a'), { id: 'wt-a', path: a })
  } finally {
    rmSync(a, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    rmSync(b, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

const ANCHOR = '.orca-git-log.gitdiff'

/** A `diff.open` request for `three.txt` in a selection of the last two commits, and the state the tab gets. */
function diffState(root: string) {
  const [three, two, one] = sh(root, 'rev-list', '-3', 'HEAD').split('\n')
  return {
    request: { root, hashes: [three, two], path: 'three.txt', to: three },
    state: {
      root,
      files: [
        { status: 'A', path: 'three.txt', from: two, to: three, newBlob: sh(root, 'rev-parse', `${three}:three.txt`) },
        { status: 'A', path: 'two.txt', from: one, to: two, newBlob: sh(root, 'rev-parse', `${two}:two.txt`) }
      ],
      index: 0
    }
  }
}

test('opening a file shows it in the Diff tab of the workspace that holds its repository', async () => {
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const { request, state } = diffState(root)
    assert.deepEqual(await worker.request('diff.open', request), { ok: true })
    assert.deepEqual(h.callsOf('editor.open'), [{ workspaceId: 'wt-1', path: ANCHOR }])
    assert.deepEqual(JSON.parse(readFileSync(join(root, ANCHOR), 'utf8')), { root, workspaceId: 'wt-1' })
    assert.match(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8'), /^\.orca-git-log\.gitdiff$/m)
    assert.equal(sh(root, 'status', '--porcelain'), '')
    assert.deepEqual(worker.posts.at(-1), { event: 'diff.show', payload: { root } })
    const shown = await worker.request('diff.state', { root })
    assert.deepEqual(shown, { ...state, open: shown?.open })
    assert.equal(await worker.request('diff.state', { root: tmpdir() }), null)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('opens the current diff file and shows Explorer in the workspace that contains it', async () => {
  const root = fixture()
  try {
    const sibling = join(root, 'test')
    mkdirSync(sibling)
    const folder = join(root, 'src')
    mkdirSync(folder)
    writeFileSync(join(folder, 'file with spaces.txt'), 'working copy')
    const h = host(root, {}, {
      'workspace.open': { opened: true },
      'commands.run': { ran: true },
      'workspace.list': {
        workspaces: [
          { id: 'wt-sibling', kind: 'folder', name: 'test', path: sibling, branch: null, hostId: null },
          { id: 'wt-folder', kind: 'folder', name: 'src', path: folder, branch: null, hostId: null }
        ],
        truncated: false
      }
    })
    const worker = await mountWorker(main, { host: h })
    assert.deepEqual(await worker.request('diff.openFile', { root, path: 'src/file with spaces.txt' }), { ok: true })
    assert.deepEqual(h.calls.filter(({ method }) => ['editor.open', 'workspace.open', 'commands.run'].includes(method)), [
      { method: 'editor.open', params: { workspaceId: 'wt-folder', path: 'file with spaces.txt' } },
      { method: 'workspace.open', params: { workspaceId: 'wt-folder' } },
      { method: 'commands.run', params: { action: 'sidebar.explorer.toggle' } }
    ])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('opening the current diff file refuses missing files and paths outside the workspace folder', async () => {
  const root = fixture()
  try {
    const folder = join(root, 'src')
    mkdirSync(folder)
    const h = host(root, {}, {
      'workspace.list': {
        workspaces: [{ id: 'wt-folder', kind: 'folder', name: 'src', path: folder, branch: null, hostId: null }],
        truncated: false
      }
    })
    const worker = await mountWorker(main, { host: h })
    for (const path of ['src/missing.txt', 'three.txt']) {
      assert.equal((await worker.request('diff.openFile', { root, path })).ok, false)
    }
    assert.deepEqual(h.callsOf('editor.open'), [])
    assert.deepEqual(h.callsOf('commands.run'), [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a Diff tab that fails to open leaves no state for a later one to show', async () => {
  const root = fixture()
  try {
    const failing = () => {
      throw hostError('action_failed', 'no editor')
    }
    const worker = await mountWorker(main, { host: host(root, {}, { 'editor.open': failing }) })
    await assert.rejects(worker.request('diff.open', diffState(root).request))
    assert.equal(await worker.request('diff.state', { root }), null)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('going to an open Diff tab shows it again without reloading it', async () => {
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const { request, state } = diffState(root)
    await worker.request('diff.open', request)
    const posted = worker.posts.length
    assert.deepEqual(await worker.request('diff.focus', { root }), { ok: true })
    assert.deepEqual(h.callsOf('editor.open'), [
      { workspaceId: 'wt-1', path: ANCHOR },
      { workspaceId: 'wt-1', path: ANCHOR }
    ])
    assert.equal(worker.posts.length, posted)
    const shown = await worker.request('diff.state', { root })
    assert.deepEqual(shown, { ...state, open: shown?.open })
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('going to the Diff tab of a repository it never showed opens nothing', async () => {
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    assert.deepEqual(await worker.request('diff.focus', { root }), { ok: false })
    assert.deepEqual(h.callsOf('editor.open'), [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a Diff tab request with a bad selection or a file outside it opens nothing', async () => {
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const good = diffState(root).request
    const bad: object[] = [
      { path: 1 },
      { to: null },
      { path: 'one.txt' },
      { to: good.hashes[1] },
      { hashes: [good.hashes[1]] }
    ]
    const refused: object[] = [{ hashes: [] }, { hashes: 'HEAD' }, { hashes: ['HEAD'] }, { hashes: Array(501).fill(good.to) }]
    for (const change of refused) await assert.rejects(worker.request('diff.open', { ...good, ...change }), JSON.stringify(change).slice(0, 100))
    for (const change of bad) {
      const result = await worker.request('diff.open', { ...good, ...change })
      assert.deepEqual(result, { ok: false, reason: 'Invalid list of files.' }, JSON.stringify(change).slice(0, 100))
    }
    assert.deepEqual(h.callsOf('editor.open'), [])
    assert.deepEqual(worker.posts, [started])
    assert.ok(!existsSync(join(root, ANCHOR)))
    assert.ok(!readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').includes(ANCHOR))
    assert.equal(await worker.request('diff.state', { root }), null)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a repository that no workspace holds opens no Diff tab', async () => {
  const root = fixture()
  const other = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const result = await worker.request('diff.open', diffState(other).request)
    assert.deepEqual(result, { ok: false, reason: 'No open workspace holds this repository. Nothing was opened.' })
    assert.deepEqual(h.callsOf('editor.open'), [])
    assert.deepEqual(worker.posts, [started])
    assert.ok(!existsSync(join(other, ANCHOR)) && !existsSync(join(root, ANCHOR)))
    assert.ok(!readFileSync(join(other, '.git', 'info', 'exclude'), 'utf8').includes(ANCHOR))
    assert.equal(await worker.request('diff.state', { root: other }), null)
    await worker.deactivate()
  } finally {
    for (const dir of [root, other]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('an anchor name taken by anything but the plugin\'s own anchor opens nothing and stays as it was', async () => {
  const root = fixture()
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-outside-')))
  try {
    const anchor = join(root, ANCHOR)
    const target = join(outside, 'notes.txt')
    writeFileSync(target, 'keep')
    const exclude = join(root, '.git', 'info', 'exclude')
    const before = readFileSync(exclude, 'utf8')
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const taken: [string, () => void][] = [
      ['a file of the user', () => writeFileSync(anchor, 'my notes\n')],
      ['an anchor of another repository', () => writeFileSync(anchor, JSON.stringify({ root: outside }))],
      ['a hard link', () => linkSync(target, anchor)],
      ['a symlink', () => symlinkSync(target, anchor)],
      ['a dangling symlink', () => symlinkSync(join(outside, 'missing'), anchor)],
      ['a directory', () => mkdirSync(anchor)]
    ]
    for (const [name, make] of taken) {
      make()
      const content = lstatSync(anchor).isFile() ? readFileSync(anchor, 'utf8') : null
      const result = await worker.request('diff.open', diffState(root).request)
      assert.deepEqual(result, { ok: false, reason: `${anchor} already exists and is not the plugin's file. Nothing was opened.` }, name)
      if (content !== null) assert.equal(readFileSync(anchor, 'utf8'), content, name)
      rmSync(anchor, { recursive: true, force: true })
    }
    assert.equal(readFileSync(target, 'utf8'), 'keep')
    assert.equal(readFileSync(exclude, 'utf8'), before)
    assert.deepEqual(h.callsOf('editor.open'), [])
    assert.deepEqual(worker.posts, [started])
    assert.equal(await worker.request('diff.state', { root }), null)
    await worker.deactivate()
  } finally {
    for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a FIFO under the anchor name is refused without blocking', async () => {
  const root = fixture()
  try {
    const anchor = join(root, ANCHOR)
    try {
      execFileSync('mkfifo', [anchor])
    } catch {
      return // no mkfifo on this platform
    }
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    const result = await worker.request('diff.open', diffState(root).request)
    assert.deepEqual(result, { ok: false, reason: `${anchor} already exists and is not the plugin's file. Nothing was opened.` })
    assert.ok(lstatSync(anchor).isFIFO())
    assert.ok(!readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').includes(ANCHOR))
    assert.deepEqual(h.callsOf('editor.open'), [])
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a workspace the anchor cannot be created in says why and opens nothing', async () => {
  if (userInfo().uid === 0) return // root writes into a read-only folder anyway
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    chmodSync(root, 0o555)
    const result = await worker.request('diff.open', diffState(root).request)
    chmodSync(root, 0o755)
    assert.deepEqual(result, { ok: false, reason: `Could not create ${join(root, ANCHOR)}: EACCES. Nothing was opened.` })
    assert.ok(!existsSync(join(root, ANCHOR)))
    assert.ok(!readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').includes(ANCHOR))
    assert.deepEqual(h.callsOf('editor.open'), [])
    await worker.deactivate()
  } finally {
    chmodSync(root, 0o755)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('the plugin\'s own anchor is not rewritten on the next file', async () => {
  const root = fixture()
  try {
    const h = host(root)
    const worker = await mountWorker(main, { host: h })
    assert.deepEqual(await worker.request('diff.open', diffState(root).request), { ok: true })
    const anchor = join(root, ANCHOR)
    const content = readFileSync(anchor, 'utf8')
    utimesSync(anchor, 1_000_000, 1_000_000)
    const { request } = diffState(root)
    assert.deepEqual(await worker.request('diff.open', { ...request, path: 'two.txt', to: request.hashes[1] }), { ok: true })
    assert.equal(statSync(anchor).mtimeMs, 1_000_000_000)
    assert.equal(readFileSync(anchor, 'utf8'), content)
    assert.equal(h.callsOf('editor.open').length, 2)
    assert.equal((await worker.request('diff.state', { root }))?.index, 1)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('stepping to another file in the Diff tab updates its state and tells the sidebar', async () => {
  const root = fixture()
  try {
    const worker = await mountWorker(main, { host: host(root) })
    await worker.request('diff.open', diffState(root).request)
    const posts = worker.posts.length
    assert.deepEqual(await worker.request('diff.index', { root, index: 1 }), { ok: true })
    assert.deepEqual(worker.posts.at(-1), { event: 'diff.current', payload: { root, path: 'two.txt' } })
    assert.equal((await worker.request('diff.state', { root }))?.index, 1)
    const bad: any[] = [{ root, index: 2 }, { root, index: -1 }, { root, index: 0.5 }, { root, index: '1' }, { root: tmpdir(), index: 0 }, { index: 0 }]
    for (const input of bad) assert.deepEqual(await worker.request('diff.index', input), { ok: false }, JSON.stringify(input))
    assert.equal(worker.posts.length, posts + 1)
    assert.equal((await worker.request('diff.state', { root }))?.index, 1)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('same-named workspaces are told apart by terminal titles, then by a previous choice', () => {
  const a = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-a-')))
  const b = realpathSync.native(mkdtempSync(join(tmpdir(), 'git-log-b-')))
  mkdirSync(`${a}-sibling`)
  try {
    const list = [
      { id: 'a', name: 'main', path: a.replace(/\\/g, '/'), branch: 'main', hostId: 'local' },
      { id: 'a2', name: 'main', path: `${a}-sibling`, branch: 'main', hostId: 'local' },
      { id: 'b', name: 'main', path: b, branch: 'main', hostId: 'local' },
      { id: 'other', name: 'main', path: b, branch: 'feature', hostId: 'local' }
    ]
    const msys = (p: string) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`)
    const context = (title: string) => ({ branch: 'main', displayName: 'main', terminals: [{ id: 't', title }] })

    assert.deepEqual(matchWorkspace(context(`MINGW64:${msys(b)}`), list), { workspace: list[2] })
    assert.deepEqual(matchWorkspace(context(`pwsh ${a}`), list), { workspace: list[0] })
    const unclear = matchWorkspace(context('Copilot'), list)
    assert.ok(unclear && 'ambiguous' in unclear)
    assert.deepEqual(unclear.ambiguous.map((w) => w.id), ['a', 'a2', 'b'])
    assert.deepEqual(matchWorkspace(context('Copilot'), list, 'b'), { workspace: list[2] })
  } finally {
    rmSync(a, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    rmSync(`${a}-sibling`, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    rmSync(b, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a second change to a repository while one is running is refused, not queued', async () => {
  const root = fixture()
  try {
    sh(root, 'branch', 'topic', 'HEAD~1')
    writeFileSync(join(root, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nsleep 1\n', { mode: 0o755 })
    const worker = await mountWorker(main, { host: host(root) })
    const head = sh(root, 'rev-parse', 'HEAD')
    const checkout = () => worker.request('action.run', { root, action: { kind: 'checkout', target: 'topic' }, expectHead: head })
    const results = await Promise.all([checkout(), checkout()])
    assert.deepEqual(results.map((result) => result.ok).sort(), [false, true], JSON.stringify(results))
    assert.match(results.find((result) => !result.ok)!.message, /still running/)
    // Free again once the first has ended.
    assert.equal((await worker.request('repo.fetch', { root })).message, 'No remotes configured.')
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a panel that shows another repository stops watching the one before', async () => {
  const roots = [fixture(), fixture()]
  try {
    const worker = await mountWorker(main, { host: host(roots[0]) })
    for (const root of roots) assert.deepEqual(await worker.request('repo.watch', { root }), { ok: true })
    for (const root of roots) sh(root, 'commit', '-q', '--allow-empty', '-m', 'four')
    // A watch posts 400 ms after the last change it sees.
    await new Promise((done) => setTimeout(done, 1500))
    const changed = worker.posts.filter((post) => post.event === 'repo.changed').map((post) => (post.payload as { root: string }).root)
    assert.deepEqual([...new Set(changed)], [roots[1]])
    await worker.deactivate()
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
