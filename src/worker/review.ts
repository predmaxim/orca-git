import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WORKTREE } from '../shared/changes.ts'
import { t } from '../shared/i18n.ts'
import { IMAGE_ID, lastAnswer, MAX_REPLY, unsentOf, waitingFor } from '../shared/notes.ts'
import type { NoteMessage, NoteReply, NoteVerdict, ReviewNote } from '../shared/protocol.ts'

export interface ReviewPaths { dir: string; notes: string; answers: string }

const FOLDER = '.orca-git-log'
const ID = /^[0-9a-f]{12}$/
const HASH = /^[0-9a-f]{40}$/

/** <root>/.orca-git-log/review-<review>/ with answers/ and, when a message names it, notes.md. */
export function reviewPaths(root: string, review: string): ReviewPaths {
  const dir = join(root, FOLDER, `review-${review}`)
  return { dir, notes: join(dir, 'notes.md'), answers: join(dir, 'answers') }
}

/** Where `guide` lies in the repository: the name comes from the text, so an agent that has read this path knows the text. */
export function guidePath(root: string, guide: string): string {
  return join(root, FOLDER, `guide-${createHash('sha256').update(guide).digest('hex').slice(0, 8)}.md`)
}

// Every line break a reader may start a line at, so no body line is left at column 0.
const indent = (text: string, by = '    '): string => text.split(/\r\n|[\n\r\v\f\x85\u2028\u2029]/).map((line) => `${by}${line}`).join('\n')

/** The form of an answer file `parseAnswer` reads. */
const ANSWER_FORM = 'line 1 "verdict: answered | confirmed | refuted | unclear", line 2 "fixed: yes | no", a blank line, then a very short answer in markdown'

/** The range a note was written in, and that its lines changed since: `outdated` holds its id (`outdatedAtHead`), `changedBy` names the commit. */
const history = (n: ReviewNote, outdated: Set<string>, name = (rev: string): string => rev): string[] => [
  ...(n.range && [n.range.from, n.range.to].every((rev) => HASH.test(rev)) ? [`Reviewed in: git diff ${name(n.range.from)}..${name(n.range.to)} (git log --oneline ${name(n.range.from)}..${name(n.range.to)})`] : []),
  ...(outdated.has(n.id) ? [`Outdated: the code at these lines changed after ${n.working ? 'the note was written' : name(n.rev)}; compare with the current file before acting.`, ...(n.changedBy ? [`Changed by: ${name(n.changedBy)} (git show ${name(n.changedBy)} -- ${n.path})`] : [])] : [])
]

const imageFiles = (m: NoteMessage, paths: ReviewPaths): string[] => {
  const files = (m.images ?? []).filter((image) => IMAGE_ID.test(image.id)).map((image) => join(dirname(paths.dir), 'images', image.id))
  return files.length ? [`Images: ${files.join(', ')}`] : []
}

/** The threads whole, for a message that cannot hold them (`reviewPrompt`) or that names their earlier messages (`chatMessage`). */
export function notesFile(notes: ReviewNote[], paths: ReviewPaths, outdated: Set<string> = new Set()): string {
  const head = [
    '# Review notes',
    `Write one answer file per thread to \`${join(paths.answers, '<thread id>.md')}\`: ${ANSWER_FORM}. Answer the messages marked NEW. A line starting with "Images:" under a message lists the files attached to that message: open them.`
  ].join('\n\n')
  const each = notes.map((n) => {
    const fresh = new Set(unsentOf(n))
    return [
      `## Thread ${n.id}`,
      `File: ${n.path}`,
      `Lines: ${n.start.line}-${n.end.line}, ${n.side} side, ${n.rev === WORKTREE ? 'in the working copy, not committed yet' : n.working ? `as of a version never committed (git show ${n.blob})` : `as of commit ${n.rev} (git show ${n.rev}:${n.path})`}`,
      ...history(n, outdated),
      'Selected:',
      indent(n.quote),
      'Messages, oldest first:',
      ...n.messages.flatMap((m, i) => {
        const time = new Date(m.at).toISOString()
        // An agent's message names the user's messages of the send it answers: a reply written meanwhile may stand between.
        const asked = m.author === 'agent' && m.review !== undefined ? n.messages.flatMap((u, j) => (u.author === 'user' && u.review === m.review ? [`[${j + 1}]`] : [])) : []
        const who = m.author === 'agent' ? `agent (${m.verdict ?? 'unclear'}, fixed: ${m.fixed ? 'yes' : 'no'}), ${time}${asked.length ? `, answers ${asked.join(', ')}` : ''}` : `user, ${time}${fresh.has(m) ? ' — NEW, answer this' : ''}`
        // Structure at column 0, the body indented: a body line `Images: …` never passes for an attachment.
        return [`[${i + 1}] ${who}:`, ...imageFiles(m, paths), indent(m.body)]
      })
    ].join('\n')
  })
  return `${[head, ...each].join('\n\n')}\n`
}

// Without the second sentence Sonnet took its compaction summary for the guide and did not read it, 4 times of 4.
const readGuide = (guide: string): string => `How to work through review notes: ${guide} - read it first, unless its full text is in your context. A summary of it does not count.`

/**
 * One line for an agent in a terminal, new or running: the notes stay in the notes file. The words hold no shell
 * metacharacter, so only a path can bring one (`promptRefusal` with `typed`).
 */
export function reviewPrompt(paths: ReviewPaths, guide: string): string {
  return `Review notes from the user are in ${paths.notes}, answer the messages marked NEW. ${readGuide(guide)}`
}

/** The longest message a chat gets whole: the CLI takes it as an argument, and a Windows command line holds 32767 characters. */
export const MAX_CHAT_TEXT = 16000

/**
 * The notes themselves, for a chat: each with its place, its code and its new messages. `guide` and the notes file, for a
 * thread with earlier messages, are named for an agent that does not have them in its context (a new chat, a compacted one).
 */
export function chatMessage(notes: ReviewNote[], paths: ReviewPaths, guide: string, outdated: Set<string> = new Set()): string {
  const short = (rev: string): string => rev.slice(0, 12)
  const each = notes.map((n, i) => {
    const fresh = unsentOf(n)
    const earlier = n.messages.length > fresh.length
    return [
      `${notes.length > 1 ? `${i + 1}. ` : ''}Review note on ${n.path}:${n.start.line}-${n.end.line} (${n.side} side, ${n.rev === WORKTREE ? 'not committed yet' : n.working ? `a version never committed, git show ${short(n.blob)}` : `commit ${short(n.rev)}`}):`,
      ...history(earlier ? { ...n, range: undefined } : n, outdated, short),
      indent(n.quote, '> '),
      ...fresh.flatMap((m) => [m.body, ...imageFiles(m, paths)]),
      `Answer file: ${join(paths.answers, `${n.id}.md`)}`,
      ...(earlier ? [`Earlier messages of this thread: "## Thread ${n.id}" in ${paths.notes} - open it only if they are not in your context.`] : [])
    ].join('\n')
  })
  // A process argument holds no NUL.
  return [...each, `In each answer file: ${ANSWER_FORM}.\n${readGuide(guide)}`].join('\n\n').replaceAll('\0', '')
}

/**
 * Why `prompt` cannot be delivered, or null: Orca takes at most 4096 characters, and the prompt must stay one line with no
 * backtick whatever the repository path holds. One `typed` into a terminal also holds no shell metacharacter: a line that
 * reaches a shell instead of an agent must hold no substitution, redirection, glob or second command.
 */
export function promptRefusal(prompt: string, typed = false): string | null {
  if (prompt.length > 4096) return t('reviewPromptTooLong')
  if (/[\x00-\x1f\x7f`]/.test(prompt) || (typed && /['"$;&|<>()\\*?!#~{}[\]]/.test(prompt))) return t('reviewPathUnusable')
  return null
}

/** Whether `path` is a real folder: a link or a file in its place is not. */
export function isFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Puts `guide` at its path unless it is there: through a rename, so a link in its place is replaced and never followed. */
function writeGuide(root: string, guide: string): void {
  const path = guidePath(root, guide)
  if (readSmallFile(path) === guide) return
  const part = `${path}.${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(part, guide, { flag: 'wx' })
    renameSync(part, path)
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  }
}

/**
 * Makes the folder of a send, with `notes` as its notes file unless that is null, and the guide beside the folders; on a
 * refusal or a failed write removes the folder. The guide stays: a running agent may still be told to read it.
 */
export function writeReview(root: string, review: string, guide: string, notes: string | null): { ok: true } | { ok: false; reason: string } {
  const paths = reviewPaths(root, review)
  const parent = join(root, FOLDER)
  if (!ID.test(review)) return { ok: false, reason: t('reviewDirTaken', { path: paths.dir }) }
  let madeParent = false
  let madeDir = false
  try {
    try {
      mkdirSync(parent)
      madeParent = true
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error
    }
    if (!isFolder(parent)) return { ok: false, reason: t('reviewDirTaken', { path: parent }) }
    try {
      mkdirSync(paths.dir)
      madeDir = true
    } catch (error: any) {
      if (error?.code === 'EEXIST') return { ok: false, reason: t('reviewDirTaken', { path: paths.dir }) }
      throw error
    }
    mkdirSync(paths.answers)
    // wx: never follows a link and never replaces a file.
    if (notes !== null) writeFileSync(paths.notes, notes, { flag: 'wx' })
    writeGuide(root, guide)
    return { ok: true }
  } catch (error: any) {
    if (madeDir) rmSync(paths.dir, { recursive: true, force: true })
    if (madeParent) {
      try {
        rmdirSync(parent)
      } catch {
        // Not empty: not ours to take.
      }
    }
    return { ok: false, reason: t('reviewWriteFailed', { code: error?.code ?? String(error) }) }
  }
}

/** Removes the folder of a review; nothing but a real folder named review-<12 hex> inside a real .orca-git-log. Best effort: never throws. */
export function removeReview(root: string, review: string): void {
  if (!ID.test(review)) return
  const { dir } = reviewPaths(root, review)
  try {
    if (isFolder(join(root, FOLDER)) && isFolder(dir)) rmSync(dir, { recursive: true, force: true })
  } catch {
    // The folder stays; the caller has nothing to do about it.
  }
}

const VERDICTS: readonly string[] = ['answered', 'confirmed', 'refuted', 'unclear']
const MAX_ANSWER = 65536

const blank = (line: string): boolean => line.trim() === ''

/**
 * Blank lines and one markdown heading may come first; then `verdict:` and `fixed:` lines in any order and case, up to
 * a blank line, then the markdown. Keys may be wrapped in `*`, `_` or backticks, values also in quotes and end with a
 * period, as agents decorate them. Null without a known verdict, or with any other line before the blank one.
 */
export function parseAnswer(text: string, now = Date.now()): NoteReply | null {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n')
  let at = 0
  while (at < lines.length && blank(lines[at])) at++
  if (at < lines.length && lines[at].trimStart().startsWith('#')) {
    at++
    while (at < lines.length && blank(lines[at])) at++
  }
  const head = new Map<string, string>()
  for (; at < lines.length && !blank(lines[at]); at++) {
    const colon = lines[at].indexOf(':')
    const key = colon < 0 ? '' : lines[at].slice(0, colon).replace(/^[\s*_`]+|[\s*_`]+$/g, '').toLowerCase()
    if (key !== 'verdict' && key !== 'fixed') return null
    const value = lines[at].slice(colon + 1).replace(/^[\s*_`'"]+|[\s*_`'"]+$/g, '').replace(/\.$/, '').trim().toLowerCase()
    if (!head.has(key)) head.set(key, value)
  }
  const verdict = head.get('verdict')
  if (!verdict || !VERDICTS.includes(verdict)) return null
  let body = lines.slice(at + 1).join('\n').trim().slice(0, MAX_REPLY)
  // The cut must not leave half of a surrogate pair.
  if (/[\uD800-\uDBFF]$/.test(body)) body = body.slice(0, -1)
  return { verdict: verdict as NoteVerdict, fixed: ['yes', 'true'].includes(head.get('fixed') ?? ''), body, at: now }
}

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants

/** The text of an answer file or a guide; null unless it is a regular file of at most MAX_ANSWER bytes, never through a link. */
function readSmallFile(path: string): string | null {
  let fd: number
  try {
    fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_ANSWER) return null
    const bytes = new Uint8Array(stat.size)
    const read = readSync(fd, bytes, 0, bytes.length, 0)
    return new TextDecoder().decode(bytes.subarray(0, read))
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/**
 * The answers found by note id, each for the send the note waits for, else for the send its last answer is for (the agent
 * may have rewritten its file): answers/<note id>.md, a regular file of at most 65536 bytes, never through a link. A note
 * or send whose id is not 12 hex is skipped: frames share the storage, so a stored id is not guaranteed.
 */
export function readAnswers(root: string, notes: ReviewNote[], now = Date.now()): Map<string, Omit<NoteMessage, 'id' | 'author'> & { review: string }> {
  const found = new Map<string, Omit<NoteMessage, 'id' | 'author'> & { review: string }>()
  for (const note of notes) {
    const review = waitingFor(note) ?? lastAnswer(note)?.review
    if (!review || !ID.test(review) || !ID.test(note.id)) continue
    // The folders above the file are real ones: a link in any of them is not followed.
    if (!isFolder(join(root, FOLDER)) || !isFolder(reviewPaths(root, review).dir) || !isFolder(reviewPaths(root, review).answers)) continue
    const text = readSmallFile(join(reviewPaths(root, review).answers, `${note.id}.md`))
    const reply = text === null ? null : parseAnswer(text, now)
    // The kind of agent is on the user's messages the send marked.
    const agent = note.messages.find((m) => m.author === 'user' && m.review === review)?.agent
    if (reply) found.set(note.id, { ...reply, review, ...(agent ? { agent } : {}) })
  }
  return found
}
