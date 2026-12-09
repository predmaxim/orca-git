import { noteBlob, placeTarget } from '../shared/notes.ts'
import type { NoteAnchor, NotePlace, ReviewNote, SelectionFile } from '../shared/protocol.ts'
import { lastLines, type Git } from './git.ts'
import { parseRaw, RAW_ENTRY } from './log.ts'

const HASH = /^[0-9a-f]{40}$/
const hex = (value: unknown): value is string => typeof value === 'string' && HASH.test(value)
/** Pairs of blobs kept at most: past it the cache starts again. */
const MAX_PAIRS = 1000

/** A hunk header of `git diff -U0`: `@@ -oldStart,oldCount +newStart,newCount @@`. */
export type Hunk = [oldStart: number, oldCount: number, newStart: number, newCount: number]

let log: (line: string) => void = () => undefined
/** Where carrying notes reports what git did not answer. */
export const setPlaceLog = (write: (line: string) => void): void => {
  log = write
}

/**
 * The hunk headers of a `git diff` output; a count git leaves out is 1. git ends a line with LF only, and a line of the file
 * starts with +, - or a space, so it is never read as one: not even past a CR, U+2028 or U+2029 in it, which a regex's `^`
 * with the m flag would take for the start of a line.
 */
export function parseHunks(diff: string): Hunk[] {
  return diff.split('\n').flatMap((line): Hunk[] => {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    return m ? [[Number(m[1]), Number(m[2] ?? 1), Number(m[3]), Number(m[4] ?? 1)]] : []
  })
}

/**
 * Lines `start..end` of the old side of `hunks` on their new side: moved by what the hunks wholly above them add or remove;
 * null when a hunk touches them. A hunk with old count 0 inserts after its old start, so it touches them when it inserts
 * between two of them.
 */
export function carryLines(hunks: Hunk[], start: number, end: number): { start: number; end: number } | null {
  let shift = 0
  for (const [oldStart, oldCount, , newCount] of hunks) {
    const last = oldCount ? oldStart + oldCount - 1 : oldStart
    if (oldCount ? oldStart <= end && last >= start : start <= oldStart && oldStart < end) return null
    if (last < start) shift += newCount - oldCount
  }
  return { start: start + shift, end: end + shift }
}

/**
 * The hunks between two blobs: from `cache` (a blob never changes) or one `git diff`. Null for binary content and for a diff
 * git was killed on (past the output cap or the time limit: the same blobs would be again), both kept, and when git refuses
 * (a blob it does not have), not kept: the blob may come with a fetch, or be in another repository. All logged.
 * `--inter-hunk-context=0`: diff.interHunkContext would join hunks over the unchanged lines between them. `--text`: a -diff or
 * binary attribute, which git matches against the blob ids too, would make it "Binary files differ"; so git compares binary
 * blobs as text too, and binary content is told by a NUL byte in the lines that changed. An empty GIT_DIFF_OPTS: git reads
 * its `--unified=<n>` over -U0, and the context lines would outdate notes next to a change.
 */
export async function blobHunks(git: Git, from: string, to: string, cache: Map<string, Hunk[] | null>): Promise<Hunk[] | null> {
  const key = `${from}:${to}`
  if (cache.has(key)) return cache.get(key) ?? null
  if (!hex(from) || !hex(to)) return null
  const diff = await git.run(['diff', '-U0', '--inter-hunk-context=0', '--text', '--no-color', '--no-ext-diff', '--no-textconv', from, to], { env: { GIT_DIFF_OPTS: '' } })
  if (!diff.ok) log(`notes not carried from ${from} to ${to}: ${lastLines(diff.stderr)}`)
  if (!diff.ok && !diff.stopped) return null
  // shortcut: git calls a blob binary for a NUL in its first 8000 bytes, this for one anywhere in a changed line (a note's own
  // blob, written on lines the Diff tab showed, has none); read the blobs' first bytes if a text file with a late NUL loses notes.
  const binary = diff.ok && diff.stdout.includes('\0')
  if (binary) log(`notes not carried from ${from} to ${to}: binary content`)
  if (cache.size >= MAX_PAIRS) cache.clear()
  const hunks = diff.ok && !binary ? parseHunks(diff.stdout) : null
  cache.set(key, hunks)
  return hunks
}

/**
 * Per file of `files`, in order: the notes written on another version of one of its sides, carried to that side's lines, or
 * outdated when their lines changed there (new side only: an old-side note sits on lines its own commit removed, and is only
 * carried). A candidate has the side's path (or, on the new side, the path before a rename in this diff) and another blob than
 * the side's; a side older than the note (its commit an ancestor of the note's) does not get it. Resolved notes are carried too.
 */
export async function placeNotes(git: Git, notes: ReviewNote[], files: SelectionFile[], cache: Map<string, Hunk[] | null>): Promise<NotePlace[][]> {
  const placed: NotePlace[][] = []
  for (const file of files) {
    const places: NotePlace[] = []
    for (const note of notes) {
      const target = placeTarget(note, file)
      const commit = note.side === 'new' ? file.to : file.from
      if (!hex(target) || !hex(note.blob) || !hex(note.rev) || !hex(commit)) continue
      if (commit !== note.rev) {
        // 1: not an ancestor; 128: a commit git does not know (rewritten by a fixup, a squash or a rebase, then collected). Both
        // are carried: the blobs are compared directly, so the history between them does not matter.
        const older = await git.run(['merge-base', '--is-ancestor', commit, note.rev])
        if (older.code !== 1 && older.code !== 128) {
          if (older.code !== 0) log(`note ${note.id} not carried: ${lastLines(older.stderr)}`)
          continue
        }
      }
      const hunks = await blobHunks(git, note.blob, target, cache)
      if (!hunks) continue
      const lines = carryLines(hunks, note.start.line, note.end.line)
      if (lines) places.push({ id: note.id, start: { line: lines.start, col: note.start.col }, end: { line: lines.end, col: note.end.col } })
      else if (note.side === 'new') places.push({ id: note.id, outdated: true })
    }
    placed.push(places)
  }
  return placed
}

/**
 * Whether one commit is in the history of another, by `<a> <b>`, for every repository and call: without a commit-graph git
 * walks the history for each, a second or more in a large repository, and every list of the notes asks again.
 */
const ancestry = new Map<string, boolean>()

/**
 * Whether commit `a` is in the history of `b` (`merge-base --is-ancestor`, remembered in `ancestry`). Null when either is not
 * 40 hex (git does not run) and for any other answer of git: 128, a commit it does not know (rewritten and collected, or not
 * fetched); anything else (git stopped), logged.
 */
export async function isAncestor(git: Git, a: string, b: string): Promise<boolean | null> {
  if (!hex(a) || !hex(b)) return null
  const pair = `${a} ${b}`
  const known = ancestry.get(pair)
  if (known !== undefined) return known
  const result = await git.run(['merge-base', '--is-ancestor', a, b])
  if (result.code !== 0 && result.code !== 1) {
    if (result.code !== 128) log(`${a} not checked against ${b}: ${lastLines(result.stderr)}`)
    return null
  }
  // Whether one commit is in the history of another never changes, except "not" in a shallow clone, which a fetch can deepen;
  // a commit git does not know (128) may come with a fetch too.
  if (result.code === 0 || (await git.run(['rev-parse', '--is-shallow-repository'])).stdout.trim() === 'false') {
    // shortcut: forgotten all at once past 10 000 pairs (a long-lived worker over many HEADs); keep the newest if that is ever slow.
    if (ancestry.size >= 10_000) ancestry.clear()
    ancestry.set(pair, result.code === 0)
  }
  return result.code === 0
}

/**
 * The ids of the new-side notes of `notes` whose lines changed between their version of the file and HEAD's, or whose file HEAD
 * no longer has (removed or renamed): for the Notes list and the agent. Only notes whose commit is in HEAD's history: for one of
 * another branch or of a rewritten commit, HEAD's file is no later version of its lines. None for a HEAD without commits, and
 * none of a pair of blobs git does not compare (`blobHunks`).
 */
export async function outdatedAtHead(git: Git, notes: ReviewNote[], cache: Map<string, Hunk[] | null>): Promise<Set<string>> {
  const outdated = new Set<string>()
  // One commit for every check of the call, though HEAD may move meanwhile.
  const head = (await git.run(['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim()
  if (!hex(head)) return outdated
  const ancestors = new Map<string, boolean>()
  const checked: ReviewNote[] = []
  for (const note of notes) {
    // A path is a line of cat-file's input.
    if (note.side !== 'new' || !hex(note.blob) || !hex(note.rev) || /[\r\n]/.test(note.path)) continue
    if (!ancestors.has(note.rev)) ancestors.set(note.rev, (await isAncestor(git, note.rev, head)) === true)
    if (ancestors.get(note.rev)) checked.push(note)
  }
  if (!checked.length) return outdated
  // One process for every path, and a path only in its input: `<commit>:<path>` is never read as an option.
  const found = await git.run(['cat-file', '--batch-check'], { input: checked.map((note) => `${head}:${note.path}\n`).join('') })
  const lines = found.stdout.split('\n')
  if (!found.ok || lines.length !== checked.length + 1) {
    log(`notes not checked against HEAD: ${lastLines(found.stderr) || 'cat-file answered another number of lines'}`)
    return outdated
  }
  for (const [i, note] of checked.entries()) {
    // `<id> blob <size>`; anything else (`<name> missing`, a folder) is no file at the path.
    const blob = /^([0-9a-f]{40}) blob /.exec(lines[i])?.[1]
    if (!blob) outdated.add(note.id)
    else if (blob !== note.blob) {
      const hunks = await blobHunks(git, note.blob, blob, cache)
      if (hunks && !carryLines(hunks, note.start.line, note.end.line)) outdated.add(note.id)
    }
  }
  return outdated
}

// Only small blobs are kept between projections. A large blob is used for this lookup and released.
const lineCache = new WeakMap<Git, Map<string, string[]>>()

async function blobLines(git: Git, blob: string): Promise<string[] | null> {
  let cache = lineCache.get(git)
  if (!cache) lineCache.set(git, cache = new Map())
  const saved = cache.get(blob)
  if (saved) return saved
  const read = await git.run(['cat-file', 'blob', blob])
  if (!read.ok) return null
  const lines = read.stdout.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (read.stdout.length <= 256_000) {
    if (cache.size >= 16) cache.clear()
    cache.set(blob, lines)
  }
  return lines
}

/** An insertion or deletion in a repeated run can slide across equal lines without changing either
 * file. Git picks one such alignment. If another alignment crosses the anchor, its position is ambiguous. */
async function ambiguousCarry(git: Git, from: string, to: string, hunks: Hunk[], original: {start: number; end: number}, carried: {start: number; end: number}): Promise<boolean> {
  for (const [old, removed, next, added] of hunks) {
    if (removed && added) continue
    const lines = await blobLines(git, added ? to : from)
    if (!lines) return true
    const range = added ? carried : original
    let pos = (added ? next : old) - 1
    const size = added || removed
    if (pos >= range.end) {
      while (pos > 0 && lines[pos - 1] === lines[pos + size - 1]) {
        if (pos-- === range.end) return true
      }
    } else {
      while (pos + size < lines.length && lines[pos] === lines[pos + size]) {
        if (++pos + size >= range.start) return true
      }
    }
  }
  return false
}

/** Lines `start..end` of `blob` on `target`: null when a hunk touches them, git does not compare the two, or the carry is ambiguous. */
export async function carryOnto(git: Git, blob: string, target: string, start: number, end: number, cache: Map<string, Hunk[] | null>): Promise<{ start: number; end: number } | null> {
  const hunks = target === blob ? [] : await blobHunks(git, blob, target, cache)
  if (!hunks) return null
  const lines = carryLines(hunks, start, end)
  return lines && !(await ambiguousCarry(git, blob, target, hunks, { start, end }, lines)) ? lines : null
}

/** Project an original anchor onto the same side of the reviewed diff. An old-side selection
 * on a removed line ceases to describe that deletion when the new side restores the line. */
export async function reviewAnchor(git: Git, anchor: NoteAnchor, files: SelectionFile[], cache: Map<string, Hunk[] | null>) {
  const file = files.find((f) => anchor.side === 'old' ? (f.oldPath ?? f.path) === anchor.path : f.path === anchor.path || f.oldPath === anchor.path)
  if (!file) return null
  const target = noteBlob(file, anchor.side)
  if (!target) return null
  const lines = await carryOnto(git, anchor.blob, target, anchor.start.line, anchor.end.line, cache)
  if (!lines) return null
  if (anchor.side === 'old' && (anchor.blob !== target || anchor.oldTarget !== (file.newBlob ?? null))) {
    // Equal relative spans preserve both the deleted lines and any unchanged context in the selection.
    const removed = async (old: string, next: string | undefined | null, first: number, last: number) => {
      if (!next) return [[0, last - first]]
      const changes = await blobHunks(git, old, next, cache)
      return changes?.flatMap(([line, count]) => {
        const from = Math.max(first, line), to = Math.min(last, line + count - 1)
        return from <= to ? [[from - first, to - first]] : []
      })
    }
    const current = await removed(target, file.newBlob, lines.start, lines.end)
    if (!current) return null
    if (anchor.oldTarget === undefined) {
      // 0.8 did not store the opposing side. Only an intact deletion proves this old-side anchor still applies.
      if (current.length !== 1 || current[0][0] !== 0 || current[0][1] !== lines.end - lines.start) return null
    } else {
      const original = await removed(anchor.blob, anchor.oldTarget, anchor.start.line, anchor.end.line)
      if (!original || JSON.stringify(current) !== JSON.stringify(original)) return null
    }
  }
  return { reviewPath: file.path, start: { ...anchor.start, line: lines.start }, end: { ...anchor.end, line: lines.end } }
}

/** A new-side anchor on the old side of the files of a view that rewrote its lines: where they were before it. No deletion rule. */
export async function oldSideAnchor(git: Git, anchor: NoteAnchor, files: SelectionFile[], cache: Map<string, Hunk[] | null>) {
  const file = files.find((f) => (f.oldPath ?? f.path) === anchor.path)
  const target = file && noteBlob(file, 'old')
  if (!file || !target) return null
  const lines = await carryOnto(git, anchor.blob, target, anchor.start.line, anchor.end.line, cache)
  return lines && { reviewPath: file.path, start: { ...anchor.start, line: lines.start }, end: { ...anchor.end, line: lines.end } }
}

/** The version a note was written on: its range's `to`, or `rev` for a note stored without a valid range (before 027665c). */
export function noteVersion(note: ReviewNote): string | undefined {
  const to = note.range?.to
  return hex(to) ? to : hex(note.rev) ? note.rev : undefined
}

/**
 * Where a note stands in a view of a commit or a run: nowhere on a view older than its version (any other answer of git shows
 * it) or without its lines; a new-side note the view rewrote, on the view's old side.
 */
async function viewAnchor(git: Git, note: ReviewNote, view: { to: string; files: SelectionFile[] }, cache: Map<string, Hunk[] | null>) {
  const version = noteVersion(note)
  if (version && version !== view.to && (await isAncestor(git, view.to, version)) === true) return null
  const at = await reviewAnchor(git, note, view.files, cache)
  if (at || note.side !== 'new') return at
  const old = await oldSideAnchor(git, note, view.files, cache)
  return old && { ...old, changedHere: true as const }
}

/** A historical revision alone cannot identify a review if several local branches contain it. */
export async function legacyOwner(git: Git, rev: string): Promise<string | undefined> {
  if (!hex(rev)) return undefined
  const refs = await git.run(['for-each-ref', '--format=%(refname)', '--contains', rev, 'refs/heads/'])
  const names = refs.stdout.trimEnd().split('\n')
  return refs.ok && names.length === 1 && names[0].startsWith('refs/heads/') ? names[0].slice('refs/heads/'.length) : undefined
}

/**
 * The notes of the review's branch, placed on its files or outdated, and the legacy ones (no branch) it cannot claim. With `view`
 * a note is still outdated by the branch's files, and placed by the view's (`viewAnchor`), never outdated by them.
 */
export async function reviewThreads(git: Git, all: ReviewNote[], review: { branch: string; files: SelectionFile[]; hashes: string[] }, cache: Map<string, Hunk[] | null>, view?: { to: string; files: SelectionFile[] }) {
  const notes: ReviewNote[] = []
  const legacy: ReviewNote[] = []
  const owners = new Map<string, string | undefined>()
  const commits = new Set(review.hashes)
  for (const note of all) {
    if (!note.branch) {
      if (!owners.has(note.rev)) owners.set(note.rev, await legacyOwner(git, note.rev))
      const owner = owners.get(note.rev)
      if (owner && owner !== review.branch) continue
      if (!owner || !commits.has(note.rev)) { legacy.push(note); continue }
    } else if (note.branch !== review.branch) continue
    const at = await reviewAnchor(git, note, review.files, cache)
    const placed = view ? await viewAnchor(git, note, view, cache) : at
    notes.push({ ...note, ...(at ? {} : { outdated: true as const }), ...placed })
  }
  return { notes, legacy }
}

/** changedBy's answers by the note's lines, version and HEAD: they never change for the same objects; null when none was found. */
const changes = new Map<string, string | null>()

/**
 * Per outdated new-side note with a version: the newest commit from it to `head` changing its path so that its lines carry onto
 * the commit's old side and not onto its new one, for "Outdated · changed in Y" and the agent. None when git refuses (a version
 * it does not know) or no commit does. One `git log` per note.
 */
export async function changedBy(git: Git, notes: ReviewNote[], head: string, cache: Map<string, Hunk[] | null>): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  if (!hex(head)) return found
  // An answer worked out while git failed (a diff killed, a blob not read) is not remembered: the next call asks again.
  let failed = false
  const watched: Git = Object.assign(Object.create(git), { run: async (...args: Parameters<Git['run']>) => { const run = await git.run(...args); if (!run.ok) failed = true; return run } })
  for (const note of notes) {
    const version = noteVersion(note)
    // shortcut: an old-side note gets "Outdated" without a commit; look for one when that is asked for.
    if (!note.outdated || note.side !== 'new' || !version || !hex(note.blob)) continue
    const key = [note.blob, note.start.line, note.end.line, note.path, version, head].join(' ')
    const known = changes.get(key)
    if (known !== undefined) {
      if (known) found.set(note.id, known)
      continue
    }
    failed = false
    // --ancestry-path: only descendants of the version, not a branch merged in that forked before it. --encoding as in findNoteCommit.
    const history = await watched.run(['log', '--encoding=UTF-8', '--format=%H', '--raw', '--no-abbrev', '-z', '-M', '--diff-merges=first-parent', '--ancestry-path', head, `^${version}`, '--', `:(literal)${note.path}`])
    if (!history.ok) continue
    const carry = (blob?: string) => blob ? carryOnto(watched, note.blob, blob, note.start.line, note.end.line, cache) : null
    // Newest first, per commit: `<hash>\0`, then its `--raw` records, as findNoteCommit reads them.
    const fields = history.stdout.split('\0')
    for (let i = 0; HASH.test(fields[i] ?? ''); ) {
      const hash = fields[i++]
      const start = i
      while (RAW_ENTRY.test(fields[i] ?? '')) i += / [RC]\d*$/.test(fields[i]) ? 3 : 2
      const file = parseRaw(fields.slice(start, i).join('\0')).find((f) => (f.oldPath ?? f.path) === note.path)
      if (file && await carry(file.oldBlob) && !(await carry(file.newBlob))) { found.set(note.id, hash); break }
    }
    // No label beats a wrong one: a diff that failed reads as "does not carry".
    if (failed) { found.delete(note.id); continue }
    if (changes.size >= 1000) changes.clear()
    changes.set(key, found.get(note.id) ?? null)
  }
  return found
}
