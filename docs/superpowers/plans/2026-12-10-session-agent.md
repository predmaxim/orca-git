# Review notes to the agent of this session: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the **To agent** menu also offers the main agents running in the workspace now (Orca chats and terminal agents) and sends the review notes to the one picked.

**Architecture:** a new worker module `src/worker/orcaCli.ts` finds and runs Orca's CLI (`orca-ide` on Linux, `orca` elsewhere) to list chats and send to one. `src/worker/main.ts` gets a `notes.sessionAgents` handler and a `target` in `notes.send`; terminal agents keep the host API (`agents.list`, `terminal.sendText`). The Diff tab's menu (`src/ui/notes.ts`) lists them.

**Tech Stack:** TypeScript run by Orca's plugin worker (Node), `node:test`, `orca plugin test`.

**Spec:** `docs/superpowers/specs/2026-12-10-session-agent-design.md`

## Global Constraints

- Only main agents: a chat row of `orca-ide agent list` (`kind: "chat"`), or an `agents.list` row with a `terminalId` and no `task`. Never a subagent, never another workspace's agent.
- The CLI is looked up only in the absolute entries of the worker's `PATH` (the rule `gitCandidates` in `src/worker/launch.ts` applies); never a hardcoded path, never the repository.
- The CLI runs through `execFile` (no shell), `cwd: tmpdir()`, `env: process.env`, `windowsHide: true`.
- A chat id must match `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`.
- The prompt keeps today's limits (`promptRefusal`): one line, at most 4096 characters, no backtick; the shell-character rule only for text typed into a terminal.
- A chat is offered whatever its state (a busy chat queues the message); a terminal agent is sendable only in state `done`.
- A send to a session agent never changes the stored "same agent" record (`agentKey(key)`).
- Code that runs the CLI carries: `// shortcut: no host API sends to a chat (stablyai/orca#43729); use it when Orca adds one.`
- `src/worker/launch.ts` uses CRLF line endings: edits keep them (check `grep -c $'\r'` equals `wc -l`).
- Tests and type checks run under `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- …`.
- Commits: plain sentences in the repository's style, no AI co-author lines; docs in the same commit as the code.

## Review Focus

1. Orca's runtime does not answer (CLI hangs): the menu still opens within the list timeout (5 s), without chats. Task 1 pins it with a sleeping fake CLI and a short timeout.
2. The CLI prints something else than the expected JSON (an error object on stdout with exit 1, plain text, nothing): no chats are listed and a send fails with the CLI's own message. Task 1.
3. The chat closed between opening the menu and the send: the notes stay unsent, the folder goes, the reason says the agent is gone. Task 2.
4. A chat's title holds new lines or is long: the menu line stays one line of at most 60 characters. Task 1.
5. The repository path holds a shell character: terminal agents are not offered, chats are. Task 2.

---

### Task 1: Orca CLI module

**Files:**
- Modify: `src/worker/launch.ts` (add `findExecutable` after `runnable`)
- Create: `src/worker/orcaCli.ts`
- Test: `src/worker/orcaCli.test.ts`

**Interfaces:**
- Produces:
  - `findExecutable(name: string, env?: Record<string, string | undefined>, platform?: string): string | null` in `launch.ts` — `gitCandidates(name, env, platform).find(runnable) ?? null`.
  - In `orcaCli.ts`:
    - `export const AGENT_KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/i` (moved from `KIND` in `main.ts`, which then imports it).
    - `export const CHAT_ID: RegExp` (the constraint above).
    - `export interface Chat { id: string; agent: string; title: string }`
    - `export function orcaCliPath(env = process.env, platform = process.platform): string | null` — `findExecutable(platform === 'linux' ? 'orca-ide' : 'orca', env, platform)`. Linux never tries `orca`: on GNOME it is the screen reader.
    - `export function oneLine(text: string, max = 60): string` — whitespace runs (new lines included) become one space, trimmed, cut to `max` characters with a trailing `…` when cut.
    - `export function parseChats(stdout: string): Chat[]` — from `{ ok: true, result: { agents: [...] } }`, rows with `kind === 'chat'`, an `orcaSessionId` matching `CHAT_ID` and an `agent` matching `AGENT_KIND`; newest `updatedAt` first; `title` through `oneLine`. Anything else gives `[]`.
    - `export function cliFailure(stdout: string, stderr: string, error: unknown): string` — `error.message` of a `{ ok: false, error: { message } }` on stdout, else the first non-empty line of stderr, else the error's message; at most 300 characters.
    - `export async function listChats(cli: string, workspacePath: string, timeoutMs = 5000): Promise<Chat[]>` — runs `agent list --worktree path:<workspacePath> --json`; never throws (`[]` on any failure).
    - `export async function sendToChat(cli: string, id: string, text: string, timeoutMs = 20000): Promise<void>` — runs `agent send --id <id> --text <text> --json`; resolves only on exit 0 with `ok === true && result.status === 'accepted'`, otherwise throws `new Error(cliFailure(...))`.

- [ ] **Step 1: Write the failing tests** in `src/worker/orcaCli.test.ts`. A helper `fakeCli(body: string): { dir: string; args: () => string[][] }` writes an executable bash script `orca-ide` into a new temporary folder; the script appends its arguments (one per line, then a `--` line) to `args.log` there and runs `body`.

```ts
test('the CLI is found only by its platform name in absolute PATH folders', () => {
  const { dir } = fakeCli('exit 0')
  assert.equal(orcaCliPath({ PATH: `.:relative:${dir}` }, 'linux'), join(dir, 'orca-ide'))
  assert.equal(orcaCliPath({ PATH: dir }, 'darwin'), null) // looks for `orca` there
  assert.equal(orcaCliPath({ PATH: '' }, 'linux'), null)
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
  const hanging = fakeCli('exec sleep 5') // exec: a child left behind would hold the pipe open past the kill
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
```

- [ ] **Step 2: Run them to see them fail**

Run: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- node --test src/worker/orcaCli.test.ts`
Expected: FAIL, `orcaCli.ts` does not exist. (If plain `node` cannot run the `.ts` tests here, run `orca plugin test .` instead, as in every later step.)

- [ ] **Step 3: Implement `findExecutable` in `launch.ts` and the module `orcaCli.ts`** with the signatures above; `main.ts` imports `AGENT_KIND` instead of its local `KIND`. `execFile` from `node:child_process` (promisified or wrapped), `maxBuffer: 1024 * 1024`, `killSignal: 'SIGKILL'` so a hanging CLI ends at the timeout. The shortcut comment of the Global Constraints goes above `listChats` and `sendToChat`.

- [ ] **Step 4: Run the tests to see them pass**

Run: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test .`
Expected: all pass, the 4 new ones included.

- [ ] **Step 5: Commit**

```bash
git add src/worker/launch.ts src/worker/orcaCli.ts src/worker/orcaCli.test.ts src/worker/main.ts
git commit -m "Find Orca's CLI in the absolute folders of PATH and use it to list the chats of a workspace and send one a message"
```

### Task 2: Worker: session agents and sending to one

**Files:**
- Modify: `src/shared/protocol.ts:490-492`
- Modify: `src/worker/main.ts` (`notes.agent` area, `sendNotes`, `notes.send` handler, around lines 1045-1180)
- Modify: `src/worker/reviewGuide.ts:4`
- Modify: `src/shared/i18n.ts` (`en` and `ru`, next to `reviewPickAgent`)
- Test: `src/worker/review.test.ts`

**Interfaces:**
- Consumes: `orcaCliPath`, `listChats`, `sendToChat`, `CHAT_ID`, `AGENT_KIND` (Task 1); existing `workspaceFor`, `agentRecord`, `isFree`, `typable`, `promptRefusal`, `markSent`, `markUnsent`, `removeReview`.
- Produces:
  - In `protocol.ts`: `export interface SessionAgent { kind: 'chat' | 'terminal'; id: string; agent: string; title: string; free: boolean }`, `export type SessionTarget = { kind: 'chat' | 'terminal'; id: string }`;
    `'notes.sessionAgents': { input: { root: string }; output: { cli: boolean; agents: SessionAgent[] } }`;
    `'notes.send'` input gains `target?: SessionTarget`, output `to` becomes `'same' | 'new' | 'session'`.
  - Worker handler `notes.sessionAgents`: chats first (`listChats(cli, workspace.path)` where `workspace = await workspaceFor(orca, key, await gitPath())`; none without a CLI or a workspace; `free: true`), then terminal agents from `agents.list` (rows with a `terminalId`, no `task`, `agent` matching `AGENT_KIND`, not the terminal of `agentRecord(key)`; `free: state === 'done'`; `title: oneLine(title ?? '')`), only when `typable(key)`. `cli` is `orcaCliPath() !== null`. A failing `agents.list` lists no terminals.
  - `notes.send` with `target`: refused with `reviewBadAgent` when `agent` is also given, the kind is neither, or the id is not a string (a chat id not matching `CHAT_ID`). Before the folder is written the target is looked up again (a chat in `listChats`, a terminal in `agents.list` with the same filters): not found → `{ ok: false, reason: t('reviewSessionGone') }`. The notes are marked sent with that row's `agent`. Delivery after `markSent`: a chat through `sendToChat`; a terminal through `isFree` then `terminal.sendText({ terminalId, text: prompt, enter: true })`. Any failure: `markUnsent`, `removeReview`, the stored record left as it is, reason `t('reviewSessionBusy')` for a terminal not free, otherwise `t('reviewSessionFailed', { error })` with the thrown message (for a terminal that did not take the text: `not accepted`). Success: `{ ok: true, review, to: 'session' }`. `promptRefusal(prompt, same !== null || target.kind === 'terminal')`.
  - New i18n keys (`en` / `ru`):
    - `reviewSessionGone`: `'That agent is not in this workspace any more: pick an agent.'` / `'Этого агента в workspace больше нет: выберите агента.'`
    - `reviewSessionBusy`: `'That agent is busy now: send again when it is done.'` / `'Агент сейчас занят: отправьте снова, когда он закончит.'`
    - `reviewSessionFailed`: `'The agent did not take the notes: {error}'` / `'Агент не принял заметки: {error}'`
  - `reviewGuide.ts` line 4 becomes: `The user left notes on a diff. Your value is an honest check: do not agree to be agreeable, and do not defend the code.` (the `review.test.ts:46` expectation follows).

- [ ] **Step 1: Write the failing tests** in `src/worker/review.test.ts`. A helper `withCli(body: string, run: (args: () => string[][]) => Promise<void>)` puts a fake `orca-ide` (as in Task 1) first on `process.env.PATH` for the duration of `run` and restores it after. `chatList(id = CHAT)` is the JSON of one chat row (`agent: 'claude'`, `title: 'fix the parser'`); `CHAT = 'a43e50f7-338b-4089-a946-da72e88f1202'`. `cliAnswering({ list, send }: { list: string; send: string }): string` gives the script body `case "$2" in list) <list>;; send) <send>;; esac`; `chatList(id = CHAT)` is the shell line `echo '<that JSON>'`; `const ACCEPTED = `echo '{"ok":true,"result":{"status":"accepted","receipt":{}}}'``.

```ts
test('the session agents are the workspace chats and its free or busy terminal agents, never dispatched ones', async () => {
  await withCli(cliAnswering({ list: chatList(), send: ACCEPTED }), async () => {
    const root = fixture()
    const agents = { agents: [
      { terminalId: 't-2', title: 'zsh\nclaude', agent: 'claude', state: 'done', stateStartedAt: 2 },
      { terminalId: 't-3', title: 'codex', agent: 'codex', state: 'working', stateStartedAt: 1 },
      { terminalId: 't-4', title: 'worker', agent: 'claude', state: 'done', stateStartedAt: 1, task: { title: 'subtask' } },
      { terminalId: null, title: null, agent: 'claude', state: 'working', stateStartedAt: 1 }
    ] }
    const worker = await mountWorker(main, { host: host(root, { 'agents.list': agents }) })
    assert.deepEqual(await worker.request('notes.sessionAgents', { root }), { cli: true, agents: [
      { kind: 'chat', id: CHAT, agent: 'claude', title: 'fix the parser', free: true },
      { kind: 'terminal', id: 't-2', agent: 'claude', title: 'zsh claude', free: true },
      { kind: 'terminal', id: 't-3', agent: 'codex', title: 'codex', free: false }
    ] })
  })
})

test('without the CLI on PATH only terminal agents are listed, and the answer says so', async () => {
  const saved = process.env.PATH
  process.env.PATH = '/nonexistent'
  try {
    const root = fixture()
    const worker = await mountWorker(main, { host: host(root, { 'agents.list': listed('done') }) })
    const answer = (await worker.request('notes.sessionAgents', { root })) as any
    assert.equal(answer.cli, false)
    assert.deepEqual(answer.agents.map((a: any) => a.kind), ['terminal'])
  } finally { process.env.PATH = saved }
})

test('notes sent to a chat go through the CLI, are marked with its kind and keep the earlier agent record', async () => {
  await withCli(cliAnswering({ list: chatList(), send: ACCEPTED }), async (args) => {
    const root = fixture()
    const record = { root, terminalId: 't-1', agent: 'codex' }
    const h = host(root, { 'agents.list': { agents: [{ terminalId: 't-1', title: null, agent: 'codex', state: 'done', stateStartedAt: 1 }] } }, { [agentKey(root)]: record })
    const worker = await mountWorker(main, { host: h })
    await enableReview(worker, root)
    const { note: a } = (await worker.request('notes.add', { root, draft: reviewDraft(root) })) as any
    const sent = (await worker.request('notes.send', { root, ids: [a.id], target: { kind: 'chat', id: CHAT } })) as any
    assert.deepEqual([sent.ok, sent.to], [true, 'session'])
    const send = args().find((call) => call[1] === 'send')!
    assert.deepEqual(send.slice(0, 4), ['agent', 'send', '--id', CHAT])
    assert.ok(send[5].includes(reviewPaths(root, sent.review).notes))
    assert.equal(h.callsOf('terminal.sendText').length + h.callsOf('agent.launch').length, 0)
    const [stored] = ((await worker.request('notes.list', { root })) as any).notes
    assert.equal(stored.messages[0].agent, 'claude')
    assert.deepEqual(await worker.request('notes.agent', { root }), { agent: 'codex' })
  })
})

test('a chat that refuses or is gone rolls the send back', async () => {
  for (const [answers, reason] of [
    [{ list: chatList(), send: `echo '{"ok":false,"error":{"message":"chat closed"}}'; exit 1` }, t('reviewSessionFailed', { error: 'chat closed' })],
    [{ list: chatList('b43e50f7-338b-4089-a946-da72e88f1202'), send: ACCEPTED }, t('reviewSessionGone')]
  ] as const) {
    await withCli(cliAnswering(answers), async () => {
      const root = fixture()
      const worker = await mountWorker(main, { host: host(root) })
      await enableReview(worker, root)
      const { note: a } = (await worker.request('notes.add', { root, draft: reviewDraft(root) })) as any
      assert.deepEqual(await worker.request('notes.send', { root, ids: [a.id], target: { kind: 'chat', id: CHAT } }), { ok: false, reason })
      const [stored] = ((await worker.request('notes.list', { root })) as any).notes
      assert.equal(stored.messages[0].sentAt, undefined)
      assert.equal(existsSync(join(root, '.orca-git-log')) ? readdirSync(join(root, '.orca-git-log')).filter((f) => f.startsWith('review-')).length : 0, 0)
    })
  }
})

test('a terminal agent of the session takes the notes when it is done, and is refused while busy', async () => {
  let state = 'working'
  const root = fixture()
  const h = host(root, { 'agents.list': () => ({ agents: [{ terminalId: 't-2', title: 'claude', agent: 'claude', state, stateStartedAt: 1 }] }), 'terminal.sendText': { accepted: true } })
  const worker = await mountWorker(main, { host: h })
  await enableReview(worker, root)
  const { note: a } = (await worker.request('notes.add', { root, draft: reviewDraft(root) })) as any
  assert.deepEqual(await worker.request('notes.send', { root, ids: [a.id], target: { kind: 'terminal', id: 't-2' } }), { ok: false, reason: t('reviewSessionBusy') })
  state = 'done'
  const sent = (await worker.request('notes.send', { root, ids: [a.id], target: { kind: 'terminal', id: 't-2' } })) as any
  assert.deepEqual([sent.ok, sent.to], [true, 'session'])
  assert.deepEqual((h.callsOf('terminal.sendText')[0] as any).terminalId, 't-2')
})

test('a repository path with shell characters offers chats but no terminal agents', async () => {
  await withCli(cliAnswering({ list: chatList(), send: ACCEPTED }), async () => {
    const root = fixture("git-log-it's-")
    const worker = await mountWorker(main, { host: host(root, { 'agents.list': listed('done') }) })
    const answer = (await worker.request('notes.sessionAgents', { root })) as any
    assert.deepEqual(answer.agents.map((a: any) => a.kind), ['chat'])
    await enableReview(worker, root)
    const { note: a } = (await worker.request('notes.add', { root, draft: reviewDraft(root) })) as any
    assert.equal(((await worker.request('notes.send', { root, ids: [a.id], target: { kind: 'chat', id: CHAT } })) as any).ok, true)
  })
})

test('a target that is not a session agent, or comes with an agent kind, is refused', async () => {
  const root = fixture()
  const worker = await mountWorker(main, { host: host(root) })
  await enableReview(worker, root)
  const { note: a } = (await worker.request('notes.add', { root, draft: reviewDraft(root) })) as any
  for (const extra of [{ target: { kind: 'chat', id: 'x' } }, { target: { kind: 'other', id: CHAT } }, { target: { kind: 'chat', id: CHAT }, agent: 'claude' }])
    assert.equal(((await worker.request('notes.send', { root, ids: [a.id], ...extra })) as any).ok, false)
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test .`
Expected: the 7 new tests FAIL (`unknown_method notes.sessionAgents`, or `ok: false` with `reviewPickAgent`).

- [ ] **Step 3: Implement** the handler, the `target` path of `sendNotes` and the `notes.send` handler (pass `target` through), the protocol types, the i18n keys and the guide line, as in Interfaces. Keep the existing same-agent and new-agent paths unchanged: their tests must pass as they are.

- [ ] **Step 4: Run the tests to see them pass**

Run: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test .`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/shared/protocol.ts src/shared/i18n.ts src/worker/main.ts src/worker/reviewGuide.ts src/worker/review.test.ts
git commit -m "Send review notes to an agent of the session: a chat of the workspace through Orca's CLI, or a terminal agent of it when it is done"
```

### Task 3: Diff tab menu, API and documentation

**Files:**
- Modify: `src/ui/api.ts:166-168`
- Modify: `src/ui/notes.ts:1178-1213` (`send`, `openSend`)
- Modify: `src/shared/i18n.ts` (`en` and `ru`, next to `notesNewAgent`)
- Modify: `README.md` ("Send notes to an agent" around line 181, "Review notes need four more permissions" around line 401, Limitations around line 553)
- Modify: `docs/orca-issues.md` (§3, last paragraph)
- Test: `src/ui/api.test.ts`

**Interfaces:**
- Consumes: `notes.sessionAgents`, `notes.send` with `target` (Task 2); `SessionAgent`, `SessionTarget` from `src/shared/protocol.ts`.
- Produces:
  - `api.notesSessionAgents(root: string): Promise<{ cli: boolean; agents: SessionAgent[] }>`
  - `api.notesSend(root, ids, branch, head, agent?, outdated?, target?: SessionTarget)`, `to: 'same' | 'new' | 'session'`
  - i18n (`en` / `ru`):
    - `notesSessionChat`: `'Chat {agent}: {title}'` / `'Чат {agent}: {title}'`
    - `notesSessionTerminal`: `'Terminal {agent}: {title}'` / `'Терминал {agent}: {title}'`
    - `notesSessionBusy`: `'{label} (busy)'` / `'{label} (занят)'`
    - `notesNoCli`: `'Chats of this workspace: register the Orca CLI in Settings → General → Orca CLI'` / `'Чаты этого workspace: зарегистрируйте Orca CLI в Settings → General → Orca CLI'`
- Menu of a scope (all, or this file): when the same agent is free, its existing line, then the session lines; otherwise the scope label (disabled), the session lines, then the new-agent kinds. One session line per agent, in the order the worker gives; a terminal agent that is not free is disabled with `notesSessionBusy`. `notesNoCli` (disabled) closes the session lines when `cli` is false. `notesSessionAgents` failing counts as `{ cli: true, agents: [] }`. A session line runs `send(ids, undefined, !!requested, { kind, id })`; it does not change the last-used kind.

- [ ] **Step 1: Write the failing test** in `src/ui/api.test.ts`:

```ts
test('a send to a session agent carries its target and no agent', async () => {
  await api.notesSend('/r', ['a'], 'topic', 'head', undefined, undefined, { kind: 'chat', id: 'a43e50f7-338b-4089-a946-da72e88f1202' })
  assert.deepEqual(last(), { root: '/r', ids: ['a'], branch: 'topic', head: 'head', target: { kind: 'chat', id: 'a43e50f7-338b-4089-a946-da72e88f1202' }, locale: 'en' })
  isJson(last())
})
```

- [ ] **Step 2: Run it to see it fail**

Run: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test .`
Expected: FAIL, `target` missing from the request.

- [ ] **Step 3: Implement** the API methods, the menu (both calls of `openSend` start together: `Promise.all` of `notesAgent` and `notesSessionAgents`, then `agents()` only without a free same agent) and the i18n keys, as in Interfaces.

- [ ] **Step 4: Update the documentation** in the same change:
  - README "Send notes to an agent": the menu also lists the agents of the workspace — each chat (through Orca's CLI `orca-ide`, `orca` on macOS and Windows, found in the absolute folders of the worker's `PATH`; register it in Settings → General → Orca CLI) and each terminal agent, main agents only (subagents and agents orchestration dispatched are never listed); a busy chat queues the notes behind its turn, a terminal agent takes them only when it is done; a send to one leaves the "same agent" as it was.
  - README permissions paragraph: sending to a chat runs Orca's CLI from the worker, which no capability covers; it goes when Orca's host API can send to a chat (stablyai/orca#43729).
  - README Limitations: "Sent" to a chat means the chat accepted the message, not that the agent read it; a CLI that does not answer within 5 s lists no chats; on Windows only an `orca.exe` / `orca.com` is found; a chat's answer shows when the notes are listed again (and on its status change if Orca reports chats in `agent.status.changed`: the live check says which).
  - `docs/orca-issues.md` §3: the plugin now reaches chats through Orca's CLI from its worker (2026-12-10); item 3 of the proposal would replace it.

- [ ] **Step 5: Run the tests and the type check**

Run: `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin test . && systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- orca plugin check . && orca plugin validate .`
Expected: all tests pass, check and validate exit 0.

- [ ] **Step 6: Commit**

```bash
git add src/ui/api.ts src/ui/api.test.ts src/ui/notes.ts src/shared/i18n.ts README.md docs/orca-issues.md
git commit -m "List the agents of the session in the To agent menu of the Diff tab, and describe sending notes to them"
```

### Task 4: Live check (after the merge to main, with the user)

- [ ] **Step 1:** `orca plugin dev request local.git-log notes.sessionAgents --data '{"root":"/home/predmaxim/Projects/orca-git-log"}' --json`. Expected: `result.result.cli` is `true` and the chat of this session is listed. `cli: false` means `orca-ide` is not on the worker's `PATH`: report it to the user (register the CLI, or start Orca with `~/.local/bin` on its `PATH`); do not hardcode a path.
- [ ] **Step 2:** `orca plugin shot local.git-log --editor /home/predmaxim/Projects/orca-git-log/.orca-git-log.gitdiff --out /tmp/session-menu.png --json` after the user opens the **To agent** menu; the chat line shows.
- [ ] **Step 3:** only if the user agrees: the user sends one test note to the chat; the chat receives the prompt, writes `answers/<id>.md`, and the answer shows in the thread (it shows at the latest when the notes are listed again; whether `agent.status.changed` fires for chats is noted in the README either way).
