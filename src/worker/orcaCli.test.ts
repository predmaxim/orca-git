import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { chatSendRefusal, listChats, orcaCliPath, parseChats, sendToChat } from './orcaCli.ts'

/** A stand-in `orca-ide` in a new folder: it logs its arguments (one per line, then `--`) and runs `body`. */
function fakeCli(body: string): { dir: string; args: () => string[][] } {
  const dir = mkdtempSync(join(tmpdir(), 'git-log-orca-cli-'))
  const log = join(dir, 'args.log')
  writeFileSync(join(dir, 'orca-ide'), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" -- >> '${log}'\n${body}\n`)
  chmodSync(join(dir, 'orca-ide'), 0o755)
  const args = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('--\n').filter(Boolean).map((call) => call.split('\n').filter((line, i, all) => i < all.length - 1 || line !== ''))
  return { dir, args }
}

test('the CLI is found only by its platform name in absolute PATH folders', () => {
  const { dir } = fakeCli('exit 0')
  assert.equal(orcaCliPath({ PATH: `.:relative:${dir}` }, 'linux'), join(dir, 'orca-ide'))
  // Elsewhere the command is `orca`, which this folder does not hold.
  assert.equal(orcaCliPath({ PATH: dir }, 'darwin'), null)
  assert.equal(orcaCliPath({ PATH: '' }, 'linux'), null)
})

test('the Orca CLI setting, then ORCA_CLI_COMMAND, come before the name lookup; a relative setting is refused', () => {
  const onPath = join(fakeCli('exit 0').dir, 'orca-ide')
  const other = join(fakeCli('exit 0').dir, 'orca-ide')
  const PATH = dirname(onPath)
  assert.equal(orcaCliPath({ PATH }, 'linux', other), other)
  assert.equal(orcaCliPath({ PATH, ORCA_CLI_COMMAND: other }, 'linux'), other)
  assert.equal(orcaCliPath({ PATH, ORCA_CLI_COMMAND: other }, 'linux', onPath), onPath)
  // A bare name is looked up in PATH; a path that is not full, or a file that is not there, finds nothing.
  assert.equal(orcaCliPath({ PATH: dirname(other) }, 'linux', 'orca-ide'), other)
  assert.equal(orcaCliPath({ PATH }, 'linux', 'bin/orca-ide'), null)
  // `~/` is the home folder, as in the review skills.
  assert.equal(orcaCliPath({ PATH }, 'linux', `~/${relative(homedir(), other)}`), other)
  assert.equal(orcaCliPath({ PATH }, 'linux', '/nonexistent/orca-ide'), null)
  assert.equal(orcaCliPath({ PATH, ORCA_CLI_COMMAND: 'relative/orca' }, 'linux'), onPath)
})

test('only main chats with a valid id and kind are listed, newest first, titles on one short line', () => {
  const row = (over: object) => ({ orcaSessionId: 'a43e50f7-338b-4089-a946-da72e88f1202', kind: 'chat', agent: 'claude', title: 't', updatedAt: 1, ...over })
  const out = JSON.stringify({ ok: true, result: { agents: [
    row({ title: 'old', updatedAt: 1 }),
    row({ orcaSessionId: 'b43e50f7-338b-4089-a946-da72e88f1202', title: 'line one\nline two ' + 'x'.repeat(80), updatedAt: 5 }),
    row({ kind: 'terminal', orcaSessionId: 'c43e50f7-338b-4089-a946-da72e88f1202' }),
    row({ orcaSessionId: 'not-a-uuid' }),
    row({ orcaSessionId: 'd43e50f7-338b-4089-a946-da72e88f1202', agent: '--help' })
  ] } })
  const chats = parseChats(out)
  assert.deepEqual(chats.map((c) => c.id[0]), ['b', 'a'])
  assert.ok(chats[0].title.startsWith('line one line two x') && chats[0].title.length === 60 && chats[0].title.endsWith('…'))
  for (const bad of ['', 'not json', '{"ok":false,"error":{"message":"x"}}', '{"ok":true,"result":{}}']) assert.deepEqual(parseChats(bad), [])
})

test('listing passes the workspace selector and gives nothing when the CLI fails or hangs', async () => {
  const ok = fakeCli(`echo '${JSON.stringify({ ok: true, result: { agents: [] } })}'`)
  assert.deepEqual(await listChats(join(ok.dir, 'orca-ide'), '/w/repo'), [])
  assert.deepEqual(ok.args()[0], ['agent', 'list', '--worktree', 'path:/w/repo', '--json'])
  const failing = fakeCli(`echo '{"ok":false,"error":{"message":"selector_not_found"}}'; exit 1`)
  assert.deepEqual(await listChats(join(failing.dir, 'orca-ide'), '/w/repo'), [])
  // exec: a child left behind would hold the pipe open past the kill.
  const hanging = fakeCli('exec sleep 5')
  const started = Date.now()
  assert.deepEqual(await listChats(join(hanging.dir, 'orca-ide'), '/w/repo', 200), [])
  assert.ok(Date.now() - started < 2000)
})

test('a send resolves only when the chat accepted it, and says why otherwise', async () => {
  const id = 'a43e50f7-338b-4089-a946-da72e88f1202'
  const accepted = fakeCli(`echo '{"ok":true,"result":{"status":"accepted","receipt":{}}}'`)
  await sendToChat(join(accepted.dir, 'orca-ide'), id, 'Review notes from the user are in /x')
  assert.deepEqual(accepted.args()[0], ['agent', 'send', '--id', id, '--text', 'Review notes from the user are in /x', '--json'])
  const refused = fakeCli(`echo '{"ok":false,"error":{"code":"agent_unknown","message":"No agent ${id} on this Orca."}}'; exit 1`)
  await assert.rejects(sendToChat(join(refused.dir, 'orca-ide'), id, 'x'), { message: `No agent ${id} on this Orca.` })
  const noisy = fakeCli(`echo 'Orca CLI is not ready; reopen Orca' >&2; exit 1`)
  await assert.rejects(sendToChat(join(noisy.dir, 'orca-ide'), id, 'x'), { message: 'Orca CLI is not ready; reopen Orca' })
})

test('a CLI that has no agent send, as Orca 1.4.271 has not, cannot send to a chat', async () => {
  const current = fakeCli('exit 0')
  assert.equal(await chatSendRefusal(join(current.dir, 'orca-ide')), null)
  assert.deepEqual(current.args()[0], ['agent', 'send', '--help'])
  const old = fakeCli(`echo '{"ok":false,"error":{"code":"invalid_argument","message":"Unknown command: agent send"}}'; exit 1`)
  assert.equal(await chatSendRefusal(join(old.dir, 'orca-ide')), 'Unknown command: agent send')
  assert.notEqual(await chatSendRefusal(join(fakeCli('exec sleep 5').dir, 'orca-ide'), 200), null)
})
