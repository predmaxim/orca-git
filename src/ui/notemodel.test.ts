import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DiffHunk, NoteMessage, ReviewNote } from '../shared/protocol.ts'
import { active, anchor, continues, coveredRange, fromBase64, GROUP_GAP_MS, marksUnsent, notesText, pickSide, placedSide, showsVerdict, sideLines, toBase64, unsent, uploadParts, whereOf } from './notemodel.ts'
import { neverSent } from '../shared/notes.ts'

const hunks: DiffHunk[] = [
  {
    oldStart: 1,
    newStart: 1,
    section: '',
    lines: [
      { kind: '-', text: 'const a = 1', old: 1 },
      { kind: '+', text: 'const a = 2', new: 1 },
      { kind: ' ', text: '', old: 2, new: 2 },
      { kind: ' ', text: 'export { a }', old: 3, new: 3 }
    ]
  }
]

test('the side comes from where the selection starts', () => {
  assert.equal(pickSide('split', 'left', ' '), 'old')
  assert.equal(pickSide('split', 'right', ' '), 'new')
  assert.equal(pickSide('unified', 'left', '-'), 'old')
  assert.equal(pickSide('unified', 'left', '+'), 'new')
  assert.equal(pickSide('unified', 'left', ' '), 'new')
})
test('a selection inside one line', () => {
  assert.deepEqual(anchor(sideLines(hunks, 'new'), { line: 1, col: 6 }, { line: 1, col: 11 }), { start: { line: 1, col: 6 }, end: { line: 1, col: 11 }, quote: 'a = 2' })
})
test('a reversed selection, and columns past the line', () => {
  assert.deepEqual(anchor(sideLines(hunks, 'new'), { line: 3, col: 99 }, { line: 1, col: 6 }),
    { start: { line: 1, col: 6 }, end: { line: 3, col: 12 }, quote: 'a = 2\n\nexport { a }' })
})
test('a selection that ends at the start of the next line stops at the end of the line before', () => {
  assert.deepEqual(anchor(sideLines(hunks, 'old'), { line: 1, col: 0 }, { line: 2, col: 0 }), { start: { line: 1, col: 0 }, end: { line: 1, col: 11 }, quote: 'const a = 1' })
})
test('points on lines the side lacks move onto it', () => {
  assert.deepEqual(anchor(sideLines(hunks, 'old'), { line: 3, col: 0 }, { line: 9, col: 2 })?.end, { line: 3, col: 12 })
  assert.deepEqual(anchor(sideLines(hunks, 'old'), { line: 0, col: 4 }, { line: 1, col: 5 })?.start, { line: 1, col: 0 })
})
test('nothing selected', () => {
  assert.equal(anchor(sideLines(hunks, 'new'), { line: 1, col: 3 }, { line: 1, col: 3 }), null)
  assert.equal(anchor(new Map(), { line: 1, col: 0 }, { line: 2, col: 4 }), null)
})
test('the part of each line a note covers', () => {
  const note = { side: 'new', start: { line: 1, col: 6 }, end: { line: 3, col: 6 } } as ReviewNote
  assert.deepEqual(coveredRange(note, 'new', 1, 11), [6, 11])
  assert.equal(coveredRange(note, 'new', 2, 0), null)
  assert.deepEqual(coveredRange(note, 'new', 3, 12), [0, 6])
  assert.equal(coveredRange(note, 'old', 1, 11), null)
  assert.equal(coveredRange(note, 'new', 4, 5), null)
})
/** A message; a user's one with `review` went out with that send, an agent's one answers it. */
const said = (author: 'user' | 'agent', body: string, review?: string): NoteMessage =>
  ({ id: body, author, body, at: 1, ...(review === undefined ? {} : author === 'user' ? { review, sentAt: 1 } : { review }) })
test('unsent notes are those with a message of the user not sent yet, not waiting for an answer and not resolved', () => {
  const a = { id: 'a', messages: [said('user', 'x', 'r'), said('agent', 'y', 'r'), said('user', 'z')] } as ReviewNote
  const sent = { id: 'b', messages: [said('user', 'x', 'r')] } as ReviewNote
  const waiting = { id: 'c', messages: [said('user', 'x', 'r'), said('user', 'z')] } as ReviewNote
  const resolved = { id: 'd', messages: [said('user', 'x')], resolvedAt: 2 } as ReviewNote
  assert.deepEqual(unsent([a, sent, waiting, resolved]), [a])
})
test('the Notes button counts the threads not resolved', () => {
  const open = { id: 'a', messages: [said('user', 'x', 'r'), said('agent', 'y', 'r')] } as ReviewNote
  const draft = { id: 'b', messages: [said('user', 'x')] } as ReviewNote
  const resolved = { id: 'c', messages: [said('user', 'x', 'r'), said('agent', 'y', 'r')], resolvedAt: 2 } as ReviewNote
  assert.deepEqual(active([open, draft, resolved]), [open, draft])
  assert.deepEqual(unsent([open, draft, resolved]), [draft])
})
test('a message continues the group of the one before: same author, same send, at most 5 minutes later', () => {
  const u = (at: number, extra: Partial<NoteMessage> = {}): NoteMessage => ({ id: String(at), author: 'user', body: 'x', at, ...extra })
  assert.equal(continues(undefined, u(0)), false)
  assert.equal(continues(u(0), u(GROUP_GAP_MS)), true)
  assert.equal(continues(u(0), u(GROUP_GAP_MS + 1)), false)
  // A clock set back starts a group: the time shown in the gutter would read as earlier than the header's.
  assert.equal(continues(u(10), u(5)), false)
  assert.equal(continues(u(0, { sentAt: 1, review: 'r1' }), u(1)), false)
  assert.equal(continues(u(0, { sentAt: 1, review: 'r1' }), u(1, { sentAt: 2, review: 'r2' })), false)
  assert.equal(continues(u(0, { sentAt: 1, review: 'r1' }), u(1, { sentAt: 1, review: 'r1' })), true)
  assert.equal(continues(u(0), { ...u(1), author: 'agent', review: 'r1' }), false)
  // Deleting the agent's answers takes `review` off the messages of their sends; their sentAt still tells the sends apart.
  assert.equal(continues(u(0, { sentAt: 1000 }), u(1, { sentAt: 130000 })), false)
  assert.equal(continues(u(0, { sentAt: 1000 }), u(1, { sentAt: 1000 })), true)
})
test('the last answer of an answered thread leaves its verdict to the header; other answers show theirs', () => {
  const answer = { ...said('agent', 'yes', 'r'), verdict: 'confirmed' } as NoteMessage
  const answered = { id: 'a', messages: [said('user', 'why?', 'r'), answer] } as ReviewNote
  assert.equal(showsVerdict(answered, answer), false)
  assert.equal(showsVerdict({ ...answered, messages: [...answered.messages, said('user', 'and?')] }, answer), true)
  assert.equal(showsVerdict({ ...answered, resolvedAt: 2 }, answer), true)
  assert.equal(showsVerdict(answered, answered.messages[0]), false)
  const plain = said('agent', 'hm', 'r')
  assert.equal(showsVerdict({ id: 'b', messages: [said('user', 'why?', 'r'), plain] } as ReviewNote, plain), false)
})
test('Not sent shows on messages only in a thread that also has sent ones', () => {
  assert.equal(marksUnsent({ id: 'a', messages: [said('user', 'x'), said('user', 'y')] } as ReviewNote), false)
  assert.equal(marksUnsent({ id: 'b', messages: [said('user', 'x', 'r'), said('user', 'y')] } as ReviewNote), true)
  assert.equal(marksUnsent({ id: 'c', messages: [said('user', 'x', 'r'), said('agent', 'y', 'r')] } as ReviewNote), false)
})
test('where a note is: one line or a range, and its side', () => {
  assert.equal(whereOf({ side: 'new', start: { line: 40, col: 0 }, end: { line: 40, col: 5 } }), 'Line 40 · new')
  assert.equal(whereOf({ side: 'old', start: { line: 44, col: 2 }, end: { line: 46, col: 0 } }), 'Lines 44–46 · old')
})
test('all threads as markdown: every message under its author, in order', () => {
  const one = { path: 'a.ts', side: 'new', start: { line: 4, col: 0 }, end: { line: 4, col: 3 }, quote: 'foo', messages: [said('user', 'why?', 'r'), said('agent', 'because', 'r')] } as ReviewNote
  const two = { path: 'b.ts', side: 'old', start: { line: 2, col: 0 }, end: { line: 3, col: 1 }, quote: 'x\ny',
    messages: [said('user', 'no', 'r'), { ...said('agent', 'yes', 'r'), agent: 'claude' }, said('user', 'still no')] } as ReviewNote
  assert.equal(notesText([one, two]),
    'a.ts:4 (new)\n> foo\n\n**You:**\nwhy?\n\n**Agent:**\nbecause\n\n---\n\nb.ts:2-3 (old)\n> x\n> y\n\n**You:**\nno\n\n**Agent · claude:**\nyes\n\n**You:**\nstill no')
})
test('an image goes in parts of 45000 bytes, the last one shorter', () => {
  assert.deepEqual(uploadParts(0), [])
  assert.deepEqual(uploadParts(45000), [[0, 45000]])
  assert.deepEqual(uploadParts(45001), [[0, 45000], [45000, 1]])
  const parts = uploadParts(5242880)
  assert.equal(parts.length, 117)
  assert.equal(parts.reduce((sum, [, length]) => sum + length, 0), 5242880)
  assert.ok(parts.every(([at, length], i) => at === i * 45000 && (length === 45000 || i === parts.length - 1)))
})
test('base64 of a part: 60000 characters for 45000 bytes, and back to the same bytes', () => {
  assert.equal(toBase64(new Uint8Array([0, 1, 2, 255])), 'AAEC/w==')
  const bytes = Uint8Array.from({ length: 45000 }, (_, i) => (i * 7) % 256)
  const text = toBase64(bytes)
  assert.equal(text.length, 60000)
  assert.deepEqual(fromBase64(text), bytes)
  assert.deepEqual(fromBase64(''), new Uint8Array())
})

test('a new-side note the view rewrote stands on the old side; a thread is never sent until a message of the user went out', () => {
  const n = { side: 'new', messages: [] } as unknown as ReviewNote
  assert.equal(placedSide(n), 'new')
  assert.equal(placedSide({ ...n, changedHere: true }), 'old')
  assert.equal(placedSide({ ...n, side: 'old' }), 'old')
  const user = (sentAt?: number): NoteMessage => ({ id: 'm', author: 'user', body: 'x', at: 1, ...(sentAt ? { sentAt } : {}) })
  assert.equal(neverSent({ ...n, messages: [user()] }), true)
  assert.equal(neverSent({ ...n, messages: [user(2), user()] }), false)
  assert.equal(neverSent({ ...n, messages: [{ ...user(), author: 'agent', sentAt: 2 } as NoteMessage] }), true)
})
