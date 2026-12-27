// The uncommitted files: reading them, moving whole files in and out of the index, and committing the index.
import { createHash } from 'node:crypto'
import { MAX_CHANGES } from '../shared/changes.ts'
import type { ActionResult, ChangedFile, ChangesResult } from '../shared/protocol.ts'
import { t } from '../shared/i18n.ts'
import { lastLines, type Git } from './git.ts'
import { operationInProgress, operationRefusal } from './rebase.ts'
import { emptyTree } from './selection.ts'

/** A file of the status, with HEAD's version of it (`<mode> <hash>`; of `oldPath` when it was renamed), zeros when HEAD has none. */
export interface Entry extends ChangedFile { was?: string }

/** The letter of the whole change from HEAD to the working copy, from the index's letter and the file's. */
function letterOf(x: string, y: string): string {
  if (y === 'D') return x === 'A' ? 'A' : 'D'
  return x === '.' ? y : x
}

/**
 * `git status --porcelain=v2 --branch -z`: https://git-scm.com/docs/git-status#_porcelain_format_version_2. A path may hold
 * any byte but NUL, so only NUL ends an entry.
 */
export function parseStatus(stdout: string): { head: string | null; files: Entry[] } {
  let head: string | null = null
  const files = new Map<string, Entry>()
  const fields = stdout.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]
    const kind = entry[0]
    if (kind === '#') {
      const oid = /^# branch\.oid ([0-9a-f]+)$/.exec(entry)
      if (oid) head = oid[1]
    } else if (kind === '1' || kind === '2') {
      // <kind> <XY> <sub> <mH> <mI> <mW> <hH> <hI> [<X><score>] <path>
      const parts = entry.split(' ')
      const at = kind === '1' ? 8 : 9
      const [x, y] = parts[1]
      const path = parts.slice(at).join(' ')
      const oldPath = kind === '2' ? fields[++i] : undefined
      files.set(path, {
        status: letterOf(x, y),
        path,
        ...(oldPath ? { oldPath } : {}),
        staged: x === '.' ? 'none' : y === '.' ? 'all' : 'part',
        ...(x === '.' ? {} : { index: `${parts[4]}${parts[7].slice(0, 16)}` }),
        was: `${parts[3]} ${parts[6]}`
      })
    } else if (kind === 'u') {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const path = entry.split(' ').slice(10).join(' ')
      files.set(path, { status: 'U', path, staged: 'conflict' })
    } else if (kind === '?') {
      const path = entry.slice(2)
      // A repository of its own (an agent's worktree): git would add a link to its commit, not its files.
      if (path.endsWith('/')) continue
      const tracked = files.get(path)
      // Taken out of the index and still on the disk: one file, with its deletion in the index and itself outside.
      if (tracked) tracked.staged = 'part'
      else files.set(path, { status: '?', path, staged: 'none' })
    }
  }
  return { head, files: [...files.values()] }
}

const rank = (file: ChangedFile): number => (file.staged === 'conflict' ? 0 : file.status === '?' ? 2 : 1)

export async function status(git: Git): Promise<{ head: string | null; files: Entry[] }> {
  // --no-optional-locks: a plain status writes the index it has refreshed, and the watcher would read the list again for it.
  const read = parseStatus(await git.out(['--no-optional-locks', '-c', 'status.renames=true', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--find-renames', '--ignore-submodules=dirty']))
  return { head: read.head, files: read.files.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path)) }
}

const inIndex = (file: ChangedFile): boolean => file.index !== undefined

function resultOf({ head, files }: { head: string | null; files: Entry[] }): ChangesResult {
  const staged = files.filter(inIndex)
  const conflicts = files.filter((file) => file.staged === 'conflict')
  const stamp = createHash('sha256')
    .update(JSON.stringify([head, staged.map((file) => [file.path, file.oldPath, file.index]).sort(), conflicts.map((file) => file.path).sort()]))
    .digest('hex')
  return { head, files: files.slice(0, MAX_CHANGES).map(({ was: _, ...file }) => file), total: files.length, staged: staged.length, conflicts: conflicts.length, stamp }
}

export const readChanges = async (git: Git): Promise<ChangesResult> => resultOf(await status(git))

/**
 * Puts all of each file into the index, or takes them out of it; the files themselves are not touched. `paths` null: all of
 * them. Only files the status lists now are touched, and never one with a conflict: adding it would mark it resolved.
 *
 * `git update-index`, not `git add` and `git restore`: they take a path with everything below it, and a file of HEAD can be a
 * folder by now, with files in it nobody ticked.
 */
export async function stageChanges(git: Git, paths: string[] | null, on: boolean): Promise<void> {
  const { files } = await status(git)
  const wanted = paths && new Set(paths)
  const chosen = files.filter((file) => file.staged !== 'conflict' && (!wanted || wanted.has(file.path)) && (on ? file.staged !== 'all' : inIndex(file)))
  // Read as UTF-8, such a name has lost its bytes, and git would not find the file.
  const [bad, named] = [chosen.filter((file) => file.path.includes('\uFFFD')), chosen.filter((file) => !file.path.includes('\uFFFD'))]
  if (named.length && on) {
    // Renamed in the working copy only (git add -N): the old path goes with it.
    const input = named.flatMap((file) => [file.path, ...(file.oldPath && !inIndex(file) ? [file.oldPath] : [])])
    await git.out(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: input.join('\0') })
  } else if (named.length) {
    // `<mode> <hash>\t<path>` puts HEAD's version back, mode 0 takes the path out. Those go first: a folder's files before the file of its name.
    const back = named.flatMap((file) => (file.status === 'C' || /^0+ /.test(file.was!) ? [] : [`${file.was}\t${file.oldPath ?? file.path}`]))
    const out = named.flatMap((file) => (file.oldPath || /^0+ /.test(file.was!) ? [`0 ${'0'.repeat(40)}\t${file.path}`] : []))
    await git.out(['update-index', '-z', '--index-info'], { input: [...out, ...back].map((line) => `${line}\0`).join('') })
  }
  if (bad.length) throw new Error(t('changesBadName', { paths: bad.map((file) => file.path).join(', ') }))
}

/**
 * Commits the index with `message`, when HEAD and the index are still the ones `stamp` names (`moved` when not): an agent of the
 * same worktree may have staged a file since the user looked. Hooks and signing run as in a terminal. A commit ends a stopped
 * merge, cherry-pick or revert, as git means it to; not a rebase, which goes on with its own message.
 */
export async function commitChanges(git: Git, message: string, stamp: string): Promise<ActionResult & { moved?: true }> {
  const read = await status(git)
  const now = { ...resultOf(read), files: read.files }
  if (now.stamp !== stamp) return { ok: false, message: t('changesMoved'), moved: true }
  if (now.conflicts) return { ok: false, message: t('changesConflicts') }
  if (!now.staged) return { ok: false, message: t('changesNothing') }
  if (!message.trim()) return { ok: false, message: t('changesNeedTitle') }
  if ((await operationInProgress(git)) === 'rebase') return { ok: false, message: (await operationRefusal(git))! }
  // whitespace, whatever commit.cleanup says: a line of the user's that starts with # stays.
  const result = await git.run(['commit', '--cleanup=whitespace', '-F', '-'], { input: message })
  if (!result.ok) return { ok: false, message: lastLines(result.stderr || result.stdout, 20) || t('gitCommandFailed', { command: 'commit' }) }
  const head = (await git.out(['rev-parse', 'HEAD'])).trim()
  // git lets go of the index while the hooks run: what a hook or another process staged by then is in the commit too.
  const had = new Set(now.files.filter(inIndex).flatMap((file) => [file.path, ...(file.oldPath ? [file.oldPath] : [])]))
  const extra = (await git.out(['diff', '--name-only', '--no-renames', '-z', now.head ?? (await emptyTree(git)), head, '--'])).split('\0').filter((path) => path && !had.has(path))
  return {
    ok: true,
    message: t('changesCommitted', { count: now.staged, hash: head.slice(0, 8) }),
    ...(extra.length ? { gitWarnings: [t('changesExtra', { paths: extra.slice(0, 20).join(', ') + (extra.length > 20 ? '…' : '') })] } : {})
  }
}
