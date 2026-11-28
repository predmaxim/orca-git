import assert from 'node:assert/strict'
import { test } from 'node:test'

// api.ts reads globalThis.orca when it is imported, so the stub goes first.
const requests: { name: string; input: Record<string, unknown> }[] = []
;(globalThis as unknown as { orca: unknown }).orca = {
  locale: 'en',
  plugin: { request: async (name: string, input: Record<string, unknown>) => { requests.push({ name, input }); if (name === 'drafts.place') return (input.anchors as unknown[]).map(() => ({})) } }
}
const { api } = await import('./api.ts')

const last = () => requests[requests.length - 1].input
// Orca checks a request's input with z.json(), which refuses an undefined value at any depth.
const isJson = (input: unknown) => assert.deepEqual(JSON.parse(JSON.stringify(input)), input)

test('a send without an agent has no agent key', async () => {
  await api.notesSend('/r', ['a'], 'topic', 'head')
  assert.equal('agent' in last(), false)
  assert.deepEqual(last(), { root: '/r', ids: ['a'], branch:'topic', head:'head', locale: 'en' })
  isJson(last())
})

test('a send to a named agent keeps it', async () => {
  await api.notesSend('/r', ['a'], 'topic', 'head', 'claude')
  assert.equal(last().agent, 'claude')
  isJson(last())
})

test('a reply without images has no images key', async () => {
  await api.noteReply('/r', 't', 'text')
  assert.equal('images' in last(), false)
  isJson(last())
})

test('a draft with undefined images has no images key', async () => {
  await api.noteAdd('/r', { path: 'a.ts', body: 'x', images: undefined } as unknown as Parameters<typeof api.noteAdd>[1], 'topic', 'head')
  assert.equal('images' in (last().draft as object), false)
  isJson(last())
})

test('notes.place carries the files as they are, without the undefined old path', async () => {
  const file = { path: 'a.ts', oldPath: undefined, status: 'M', from: 'p', to: 't', oldBlob: 'o', newBlob: 'n' }
  await api.notesPlace('/r', [file])
  assert.equal(requests[requests.length - 1].name, 'notes.place')
  assert.deepEqual(last(), { root: '/r', files: [{ path: 'a.ts', status: 'M', from: 'p', to: 't', oldBlob: 'o', newBlob: 'n' }], locale: 'en' })
  isJson(last())
})

test('draft placement strips legacy conversation history and pages ten long Unicode anchors within the frame message limit', async () => {
  requests.length = 0
  const anchors = Array.from({length:10}, (_,i) => ({
    branch:'topic',anchor:{path:'名'.repeat(3500)+i,rev:'a'.repeat(40),blob:'b'.repeat(40),side:'new' as const,
      start:{line:i+1,col:0},end:{line:i+1,col:1},quote:'文'.repeat(2000),messages:[{body:'m'.repeat(100000)}]}
  }))
  const answer = await api.placeDrafts('/repo','topic','a'.repeat(40),anchors)
  assert.equal(answer.length,10)
  assert.ok(requests.length>1)
  assert.ok(requests.every(r=>new TextEncoder().encode(JSON.stringify(r.input)).length<65536))
  const sent = requests.flatMap(r=>r.input.anchors as typeof anchors)
  assert.deepEqual(sent.map(d=>d.anchor.start.line),anchors.map(d=>d.anchor.start.line))
  assert.ok(sent.every(d=>!('messages' in d.anchor) && !('quote' in d.anchor)))
})
