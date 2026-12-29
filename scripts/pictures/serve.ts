// Serves the real panel and Diff tab with the real worker on the demo repository, for the README's pictures. run.sh copies it
// among the worker's tests of a copy of the tree, where Orca's test runner starts it.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import * as nodeModule from 'node:module'
import { mountWorker, test } from 'orca/testing'
import * as main from './main.ts'
import { addNote } from './notes.ts'
import { host } from './testkit.ts'

const dir = process.env.PICTURES!
const root = `${dir}/uploads`
const tree = `${dir}/tree`
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const branch = 'feature/resume-uploads'

test('serve', async () => {
  const data: Record<string, any> = {}
  const store = { get: async (k: string) => structuredClone(data[k] ?? null), set: async (k: string, v: unknown) => void (data[k] = structuredClone(v)), delete: async (k: string) => void delete data[k] }
  const min = 60_000
  const head = git('rev-parse', 'HEAD'), base = git('merge-base', 'HEAD', 'origin/main')
  const blob = (path: string) => git('rev-parse', `HEAD:${path}`)
  const line = (text: string, n: number) => text.split('\n')[n - 1]
  const at = (text: string, n: number, from = 0) => ({ start: { line: n, col: from }, end: { line: n, col: line(text, n).length }, quote: line(text, n).slice(from) })
  const upload = git('show', 'HEAD:src/api/upload.ts'), progress = git('show', 'HEAD:src/store/progress.ts')
  const put = async (draft: any, ago: number, answer?: any, working?: true) => {
    const made: any = await addNote(store as any, root, { rev: head, side: 'new', ...draft }, Date.now() - ago * min, branch, working ? undefined : { from: base, to: head }, working)
    if (!made.ok) throw Error(made.reason)
    if (!answer) return
    const key = Object.keys(data).find((k) => k.endsWith(made.note.id))!
    Object.assign(data[key].messages[0], { review: 'r1', sentAt: Date.now() - (ago - 1) * min })
    data[key].messages.push({ id: 'a' + ago, author: 'agent', agent: 'claude', at: Date.now() - 11 * min, review: 'r1', ...answer })
  }
  const find = (text: string, part: string) => text.split('\n').findIndex((l) => l.includes(part)) + 1
  /** The notes of a picture: of the review, of the uncommitted files, or none. */
  const seed = async (set: string) => {
    for (const k of Object.keys(data)) if (/^notes?:|^pending/.test(k)) delete data[k]
    if (set === 'review') {
      const [file, other] = ['src/api/upload.ts', 'src/store/progress.ts']
      await put({ path: file, blob: blob(file), ...at(upload, find(upload, 'remember(file.name')), body: 'Is a chunk sent twice when the connection drops after the server has stored it?' }, 25,
        { verdict: 'confirmed', body: 'Yes. `remember` runs only after the answer, so the chunk goes again. The server drops a chunk it already has, by `name` and `from`, so the file stays whole.' })
      await put({ path: file, blob: blob(file), ...at(upload, find(upload, 'BACKOFF_MS * attempt')), body: 'Wait with a random part too, or all the clients come back at once.' }, 0)
      await put({ path: other, blob: blob(other), ...at(progress, find(progress, 'sent.set')), body: 'Two files with one name share this key.' }, 0)
    }
    if (set === 'changes') {
      const text = readFileSync(`${root}/src/api/upload.ts`, 'utf8')
      await put({ path: 'src/api/upload.ts', blob: git('hash-object', '-w', 'src/api/upload.ts'), ...at(text, find(text, 'remember(file.name, to)')), body: 'If a tab is closed here, does the next start skip this chunk?' }, 25,
        { verdict: 'confirmed', fixed: true, body: 'Yes, it did: the progress lived in memory only. `remember` now writes it to `localStorage`, and `upload` clears it when the file is done.' }, true)
    }
  }

  const worker = await mountWorker(main, { host: host(root, {
    'workspace.readContext': { branch, displayName: 'uploads', terminals: [] },
    'workspace.list': { workspaces: [{ id: 'wt-1', kind: 'worktree', name: 'uploads', path: root, branch: `refs/heads/${branch}`, hostId: null }], truncated: false },
    'agents.list': { agents: [] },
    'storage.get': ({ key }: any) => ({ value: structuredClone(data[key] ?? null) }),
    'storage.set': ({ key, value }: any) => ((data[key] = structuredClone(value)), { ok: true }),
    'storage.delete': ({ key }: any) => (delete data[key], { ok: true })
  }) })
  let stop = () => {}
  const done = new Promise<void>((r) => (stop = r))
  const mime: Record<string, string> = { html: 'text/html', css: 'text/css', svg: 'image/svg+xml', woff2: 'font/woff2', png: 'image/png' }
  const frame = (kind: string) => `<style>:root{--orca-background:#0a0a0a;--orca-foreground:#fafafa;--orca-card:#171717;--orca-card-foreground:#fafafa;--orca-popover:#171717;--orca-popover-foreground:#fafafa;--orca-muted:#262626;--orca-muted-foreground:#acacac;--orca-accent:#404040;--orca-accent-foreground:#fafafa;--orca-border:#ffffff12;--orca-input:#ffffff26;--orca-primary:#e5e5e5;--orca-primary-foreground:#171717;--orca-secondary:#262626;--orca-secondary-foreground:#fafafa;--orca-ring:#737373;--orca-destructive:#ff6568;--orca-destructive-foreground:#fafafa;--orca-radius:10px}@font-face{font-family:Geist;src:url(/geist.woff2);font-weight:100 900}</style><script>document.documentElement.classList.add('dark');window.orca=parent.bridge('${kind}',window)</script>`
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x')
    try {
      if (url.pathname === '/quit') return res.end('bye'), stop()
      if (url.pathname === '/seed') return await seed(url.searchParams.get('set')!), void res.end('ok')
      if (url.pathname === '/posts') return void res.end(JSON.stringify(worker.posts.slice(Number(url.searchParams.get('from')))))
      if (url.pathname === '/rpc') {
        let body = ''
        for await (const part of req) body += part
        const { name, input, panel } = JSON.parse(body)
        const answer = await worker.request(name as any, input, { panel }).then((value: unknown) => ({ value }), (error: any) => ({ error: String(error?.message ?? error), code: error?.code }))
        return void res.end(JSON.stringify(answer))
      }
      if (url.pathname === '/') return void res.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(`${tree}/scripts/pictures/page.html`, 'utf8').replace('__ROOT__', root))
      if (url.pathname === '/geist.woff2') return void res.writeHead(200, { 'content-type': 'font/woff2' }).end(readFileSync(process.env.GEIST!))
      let body: Buffer | string = readFileSync(tree + url.pathname)
      const ext = url.pathname.split('.').pop()!
      if (ext === 'ts') body = (nodeModule as any).stripTypeScriptTypes(body.toString())
      if (ext === 'html') body = body.toString().replace('</head>', frame(url.pathname.includes('diff') ? 'diff' : 'log') + '</head>')
      res.writeHead(200, { 'content-type': mime[ext] ?? 'text/javascript' }).end(body)
    } catch (error) {
      res.writeHead(404).end(String(error))
    }
  }).listen(8931, '127.0.0.1')
  const limit = setTimeout(stop, 120_000)
  await done
  clearTimeout(limit)
  server.closeAllConnections()
  server.close()
  await worker.deactivate()
})
