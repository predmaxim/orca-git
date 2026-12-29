// Takes the README's pictures of the demo served by serve.ts into the folder given; run.sh starts both.
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function open(query, w = 1440, h = 900, scale = 16 / 9) {
  const dir = mkdtempSync(process.env.PICTURES + '/profile-')
  const c = spawn('chromium', ['--headless', '--disable-gpu', '--no-first-run', '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=' + dir, `--window-size=${w},${Math.ceil(h)}`, 'about:blank'], { stdio: 'ignore' })
  // A scene that fails leaves its browser to this.
  process.on('exit', () => c.kill())
  while (!existsSync(dir + '/DevToolsActivePort')) await sleep(50)
  await sleep(100)
  const p = readFileSync(dir + '/DevToolsActivePort', 'utf8').split('\n')[0]
  const page = (await (await fetch(`http://127.0.0.1:${p}/json`)).json()).find((t) => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r))
  let id = 0; const wait = new Map()
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { wait.get(d.id)(d.result ?? d); wait.delete(d.id) } }
  const send = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })) })
  const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw Error(e.slice(0, 80) + ' => ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)); return r.result.value }
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: Math.ceil(h), deviceScaleFactor: scale, mobile: false })
  await send('Page.navigate', { url: 'http://localhost:8931/?' + query })
  const until = async (e, what = e) => { for (let i = 0; i < 100; i++) { if (await ev(`!!(${e})`).catch(() => false)) return; await sleep(60) } throw Error('never: ' + what + ' | ' + (await ev('errors.join(" / ")').catch(() => ''))) }
  // A real click on the element `find` (an expression over P() or D()) gives, in its frame.
  const click = async (find, modifiers = 0) => {
    await until(find)
    const [x, y] = await ev(`(()=>{const e=${find};e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),f=e.ownerDocument.defaultView.frameElement.getBoundingClientRect();return [f.left+r.left+Math.min(r.width/2,60),f.top+r.top+r.height/2]})()`)
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0, modifiers })
    await sleep(200)
  }
  const away = () => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: Math.floor(h) - 1 })
  return { ev, until, sleep, click, away,
    shot: async (out) => { await ev('document.fonts.ready.then(()=>Promise.all([P().fonts.ready,D().fonts.ready]).then(()=>0))').catch(() => 0); await sleep(250); writeFileSync(out, Buffer.from((await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 1 } })).data, 'base64')) },
    async close() { c.kill(); await new Promise((r) => c.once('exit', r)); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } }
}

const out = process.argv[2]
const sec = (id) => `P().querySelector('.col-section[data-section=${id}]')`
const seed = (set) => fetch('http://localhost:8931/seed?set=' + set)
const only = async (b, ...open) => { for (const id of ['branches', 'changes', 'commits', 'files', 'details']) if (await b.ev(`${sec(id)}.classList.contains('collapsed')`) === open.includes(id)) { await b.click(`${sec(id)}.querySelector('.sec-head')`) } }
const commit = (text) => `[...${sec('commits')}.querySelectorAll('.row, [role=option], [role=row]')].find(r=>r.textContent.includes(${JSON.stringify(text)}))`
const file = (id, path) => `${sec(id)}.querySelector('.ft-row.file[data-key="${path}"], .ch-row[data-key="/${path}"]')`
const run = {
  async git() {
    await seed('none'); const b = await open('panel=641'); await b.until(`${sec('changes')}.textContent.includes('in the index')`); await only(b, 'commits', 'files')
    await b.click(commit('Merge pull request #42')); await b.click(commit('Ignore case'), 8)
    await b.click(file('files', 'src/api/upload.ts')); await b.until(`D().querySelector('.d-half')`); await b.away(); return b
  },
  async branches() {
    await seed('none'); const b = await open('panel=641&panelPrefs=' + encodeURIComponent(JSON.stringify({ sections: { weights: { branches: 2.8, commits: 2 } } }))); await b.until(`${sec('changes')}.textContent.includes('in the index')`); await only(b, 'changes'); await b.click(file('changes', 'src/store/progress.ts')); await b.until(`D().querySelector('.d-half')`)
    await only(b, 'branches', 'commits'); await b.click(`${sec('commits')}.querySelector('.filter-row .clear, .filters .x, [title^=Clear], [aria-label^=Clear]')`)
    await b.away(); return b
  },
  async review() {
    await seed('review'); const b = await open('panel=501&prefs=' + encodeURIComponent('{"diffMode":"split"}')); await b.until(`${sec('changes')}.textContent.includes('in the index')`)
    await b.sleep(700); if (await b.ev(`P().querySelector('.review-toggle').getAttribute('aria-pressed')`) === 'false') await b.click(`P().querySelector('.review-toggle')`); await b.click(file('files', 'src/api/upload.ts')); await b.until(`D().querySelectorAll('.d-note').length>1`); await b.away(); return b
  },
  async changes() {
    await seed('changes'); const b = await open('panel=501'); await b.until(`${sec('changes')}.textContent.includes('in the index')`); await only(b, 'changes', 'commits')
    await b.click(`${sec('changes')}.querySelector('.tool[title="Show folders"]')`); await b.click(file('changes', 'src/api/upload.ts')); await b.until(`D().querySelector('.d-note')`)
    await b.ev(`(()=>{const [a,c]=['input:not([type=checkbox])','textarea'].map(s=>${sec('changes')}.querySelector(s));const set=(e,v)=>{e.value=v;e.dispatchEvent(new (e.ownerDocument.defaultView.Event)('input',{bubbles:true}))};set(a,'feat(ABC-110): Keep the progress over a reload');set(c,'The last chunk sent goes to localStorage, so a closed tab resumes too.')})()`); await b.away(); return b
  },
  async diff() {
    await seed('none'); let b = await open('panel=641'); await b.until(`${sec('changes')}.textContent.includes('in the index')`); await only(b, 'commits', 'files')
    await b.click(commit('Merge pull request #42')); await b.click(commit('Ignore case'), 8); await b.click(file('files', 'src/api/upload.ts')); await b.until(`D().querySelector('.d-half')`); await b.close()
    b = await open('panel=0&prefs=' + encodeURIComponent('{"diffMode":"split"}'), 1350, 472.5); await b.until(`D().querySelectorAll('.d-half').length===2`); await b.away(); return b
  }
}
// The review is remembered by the worker: each scene but its own starts without it.
for (const name of Object.keys(run)) {
  try { const b = await run[name](); await b.click(`D().querySelector('.files-count')`); await b.away(); await b.shot(`${out}/${name}-dark.png`); const errors = await b.ev('errors'); if (errors.length) console.log(name, errors); await b.ev(`P().querySelector('.review-toggle[aria-pressed=true]')?.click()`); await b.sleep(300); await b.close(); console.log(name, 'ok') } catch (e) { console.log(name, String(e).slice(0, 500)); process.exitCode = 1 }
}
process.exit()
