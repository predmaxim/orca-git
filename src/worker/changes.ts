// The uncommitted files: reading them, moving whole files in and out of the index, and committing the index.
import { createHash } from 'node:crypto'
import { MAX_CHANGES } from '../shared/changes.ts'
import type { ActionResult, ChangedFile, ChangesResult } from '../shared/protocol.ts'
import { t } from '../shared/i18n.ts'
import { lastLines, type Git } from './git.ts'
import { operationInProgress, operationRefusal } from './rebase.ts'

/** The letter of the whole change from HEAD to the working copy, from the index's letter and the file's. */
function letterOf(x: string, y: string): string {
  if (y === 'D') return x === 'A' ? 'A' : 'D'
  return x === '.' ? y : x
}

/**
 * `git status --porcelain=v2 --branch -z`: https://git-scm.com/docs/git-status#_porcelain_format_version_2. A path may hold
 * any byte but NUL, so only NUL ends an entry.
 */
export function parseStatus(stdout: string): { head: string | null; files: ChangedFile[] } {
  let head: string | null = null
  const files = new Map<string, ChangedFile>()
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
        ...(x === '.' ? {} : { index: `${x}${parts[4]}${parts[7].slice(0, 16)}` })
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

async function status(git: Git): Promise<{ head: string | null; files: ChangedFile[] }> {
  // --no-optional-locks: a plain status writes the index it has refreshed, and the watcher would read the list again for it.
  const read = parseStatus(await git.out(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--find-renames', '--ignore-submodules=dirty']))
  return { head: read.head, files: read.files.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path)) }
}

const inIndex = (file: ChangedFile): boolean => file.index !== undefined

function resultOf({ head, files }: { head: string | null; files: ChangedFile[] }): ChangesResult {
  const staged = files.filter(inIndex)
  const conflicts = files.filter((file) => file.staged === 'conflict')
  const stamp = createHash('sha256')
    .update(JSON.stringify([head, staged.map((file) => [file.path, file.oldPath, file.index]).sort(), conflicts.map((file) => file.path).sort()]))
    .digest('hex')
  return { head, files: files.slice(0, MAX_CHANGES), total: files.length, staged: staged.length, conflicts: conflicts.length, stamp }
}

export const readChanges = async (git: Git): Promise<ChangesResult> => resultOf(await status(git))

/** Paths for git's stdin, each taken as it is: no `*`, no `:(magic)`. */
const listed = (paths: string[]) => ({ input: paths.join('\0'), env: { GIT_LITERAL_PATHSPECS: '1' } })
const FROM_STDIN = ['--pathspec-from-file=-', '--pathspec-file-nul']

/**
 * Puts all of each file into the index, or takes them out of it; the files themselves are not touched. `paths` null: all of
 * them. Only files the status lists now are touched, and never one with a conflict: adding it would mark it resolved.
 */
export async function stageChanges(git: Git, paths: string[] | null, on: boolean): Promise<void> {
  const { head, files } = await status(git)
  const wanted = paths && new Set(paths)
  const chosen = files.filter((file) => file.staged !== 'conflict' && (!wanted || wanted.has(file.path)) && (on ? file.staged !== 'all' : inIndex(file)))
  if (!chosen.length) return
  if (on) await git.out(['add', '-A', ...FROM_STDIN], listed(chosen.map((file) => file.path)))
  else {
    // A rename is two paths of the index.
    const both = listed(chosen.flatMap((file) => [file.path, ...(file.oldPath ? [file.oldPath] : [])]))
    // Before the first commit there is no version to restore: the file leaves the index (-f: also when edited since).
    if (head === null) await git.out(['rm', '--cached', '-q', '-f', ...FROM_STDIN], both)
    else await git.out(['restore', '--staged', ...FROM_STDIN], both)
  }
}

/**
 * Commits the index with `message`, when HEAD and the index are still the ones `stamp` names (`moved` when not): an agent of the
 * same worktree may have staged a file since the user looked. Hooks and signing run as in a terminal. A commit ends a stopped
 * merge, cherry-pick or revert, as git means it to; not a rebase, which goes on with its own message.
 */
export async function commitChanges(git: Git, message: string, stamp: string): Promise<ActionResult & { moved?: true }> {
  const now = await readChanges(git)
  if (now.stamp !== stamp) return { ok: false, message: t('changesMoved'), moved: true }
  if (now.conflicts) return { ok: false, message: t('changesConflicts') }
  if (!now.staged) return { ok: false, message: t('changesNothing') }
  if (!message.trim()) return { ok: false, message: t('changesNeedTitle') }
  if ((await operationInProgress(git)) === 'rebase') return { ok: false, message: (await operationRefusal(git))! }
  // whitespace, whatever commit.cleanup says: a line of the user's that starts with # stays.
  const result = await git.run(['commit', '--cleanup=whitespace', '-F', '-'], { input: message })
  if (!result.ok) return { ok: false, message: lastLines(result.stderr || result.stdout, 20) || t('gitCommandFailed', { command: 'commit' }) }
  const head = (await git.out(['rev-parse', 'HEAD'])).trim()
  return { ok: true, message: t('changesCommitted', { count: now.staged, hash: head.slice(0, 8) }) }
}
