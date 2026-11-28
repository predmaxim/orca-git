const expect = (ok, message) => { if (!ok) throw Error(message) }
const root = '/example', branch = 'topic', head = 'a'.repeat(40), blob = 'b'.repeat(40)
const key = 'git-log.drafts.' + root
const anchor = { path: 'f.ts', blob, rev: head, side: 'new', start: {line: 1, col: 0}, end: {line: 1, col: 4}, quote: 'code' }
const format = (n) => ({anchor, key: 'legacy-' + n, text: 'kept ' + n, start: '', images: []})
const records = () => JSON.parse(localStorage.getItem(key) ?? '[]')
let place, paths, wireAnchors, upload, writes = 0
const uploaded = {id:'eeccddeeff11.png',name:'pasted.png',bytes:17}
const pasteImage = () => {
  const clipboard = new DataTransfer()
  clipboard.items.add(new File(['fixture'], uploaded.name, {type:'image/png'}))
  document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', {clipboardData:clipboard, bubbles:true}))
}
window.orca = {locale: 'en', plugin: { async request(name, args) {
  if (name === 'drafts.paths') { paths = args; return args.paths ?? [] }
  if (name === 'drafts.place') { wireAnchors = args.anchors; return args.anchors.map((d) => place(d)) }
  if (name === 'images.put') { upload = Promise.withResolvers(); return upload.promise }
  if (name === 'notes.review' || name === 'notes.list' || name === 'review.notes') return {notes: [], legacy: []}
  if (name === 'skills.list') return {skills: []}
  if (name === 'images.get') throw Error('fixture file')
  if (name === 'notes.add' || name.startsWith('review.send')) writes++
  throw Error(name)
}}}
const { mountNotes } = await import('../src/ui/notes.ts')
const file = {path: 'f.ts', status: 'A', newBlob: blob, to: head}
const wait = async (fn) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return
    await new Promise((done) => setTimeout(done, 10))
  }
  throw Error('timed out: ' + fn)
}

async function open(files) {
  document.body.replaceChildren()
  document.body.className = 'diff-view'
  const main = document.createElement('main'), draftHost = document.createElement('section')
  draftHost.className = 'd-draft-host'
  document.body.append(main, draftHost)
  const diff = {hunks: [{lines: [{kind: '+', new: 1, text: 'code'}, {kind: '+', new: 2, text: 'more'}]}]}
  let current = 0
  const notes = mountNotes({root, files, branch, head, draftHost, onAgent() {}, closed() {}, rerender: render,
    show(index, whole, then) { current = index; render(); then() }})
  document.body.prepend(...notes.buttons)
  function render() {
    main.replaceChildren()
    if (!files[current]) return
    notes.attach(main, diff, files[current], 'unified')
    for (const [idx, text] of ['code', 'more'].entries()) {
      const cell = document.createElement('div')
      cell.className = 'd-code add'
      cell.dataset.new = String(idx + 1)
      cell.textContent = text
      main.append(cell, ...notes.rowsAfter('new', idx + 1, 'unified'))
    }
  }
  render()
  await notes.load()
  notes.restore()
  const select = (line) => {
    const cell = main.querySelector(`[data-new="${line}"]`)
    main.dataset.pick = 'new'
    const range = document.createRange()
    range.selectNodeContents(cell)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    expect(notes.addFromSelection(), 'selected lines can open or reanchor an editor')
  }
  return {notes, select, draftHost, current: () => current}
}
const input = (text) => {
  const area = document.querySelector('textarea')
  area.value = text
  area.dispatchEvent(new Event('input', {bubbles: true}))
}
async function run() {
  const css = document.createElement('link')
  css.rel = 'stylesheet'
  css.href = '/src/ui/styles.css'
  document.head.append(css)
  await new Promise((resolve) => { css.onload = resolve })
  const old = Array.from({length: 10}, (_, n) => ({...format(n), branch: 'other'}))
  old[0].anchor = {...anchor, messages:[{body:'old thread'}], images:[uploaded]}
  place = (d) => ({branch: d.branch})
  localStorage.setItem(key, JSON.stringify(old))
  let view = await open([file])
  view.select(1)
  input('cannot lose this')
  expect(records().length === 10 && old.every((d) => records().some((r) => r.key === d.key)), 'a full draft store preserves every previous record')
  expect(view.notes.hold('refresh pending') && document.querySelector('textarea').value === 'cannot lose this', 'quota failure keeps the active input on screen')
  expect(document.querySelector('.d-note-error').textContent.length, 'storage failure appears in the editor')
  pasteImage()
  await wait(() => upload)
  expect(view.notes.hold('upload pending', true), 'the active upload holds its editor across leaving review')
  expect(view.draftHost.querySelector('textarea')?.value === 'cannot lose this' && !view.notes.buttons[0].checkVisibility(), 'a blocked review exit shows only the held input')
  document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',bubbles:true}))
  expect(writes === 0, 'the held-off editor cannot submit the old review')
  view.notes.hold('upload pending', false)
  expect(view.notes.buttons[0].checkVisibility() && document.querySelector('.d-notes textarea'), 'returning to review restores the inline input and tools')
  upload.resolve({ok:true,image:uploaded})
  await wait(() => paths?.images?.includes(uploaded.id) && paths.paths.includes(file.path))
  expect(records().every(d => !d.images.some(image => image.id === uploaded.id)), 'even a full store pins the image while it exists only in the editor')
  view.notes.hold('quota pending', true)
  document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',bubbles:true}))
  expect(writes === 0, 'a quota-blocked editor cannot add a review note after leaving the mode')
  view.notes.hold('quota pending', false)
  document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true}))
  await wait(() => !paths.images.includes(uploaded.id) && !paths.paths.includes(file.path))
  view.select(1)
  input('cannot lose this')
  localStorage.setItem(key, JSON.stringify(old.slice(0, 9)))
  expect(!view.notes.hold('refresh pending'), 'a successful retry releases the pending view')
  const saved = records().find((d) => d.text === 'cannot lose this')
  expect(saved && saved.branch === branch && saved.anchor.quote === 'code', 'retry keeps branch and original lines')
  view.notes.dispose()
  const withImage = {...saved, images:[{id:'bbccddeeff11.png',name:'before.png',bytes:17}]}
  const ambiguous = {...format(50), anchor: {...anchor, path:'legacy.ts'}, text:'old unknown'}
  localStorage.setItem(key, JSON.stringify([old[0], ambiguous, withImage]))
  place = (d) => ({branch: d.branch})
  view = await open([])
  const sent = wireAnchors.find(d => d.branch === 'other').anchor
  expect(!('quote' in sent || 'messages' in sent || 'images' in sent), 'placement transmits only coordinates even for 0.8 reply drafts containing a full discussion')
  view.notes.buttons[0].click()
  await wait(() => document.querySelector('.popover')?.textContent.includes('cannot lose this'))
  expect(document.querySelector('.popover').textContent.includes('old unknown') && !document.querySelector('.popover').textContent.includes('kept 0'), 'worktree list includes ambiguous and current drafts, excluding another branch')
  const resume = [...document.querySelectorAll('.popover button')].find((b) => b.textContent.includes('cannot lose this') || b.closest('.notes-item')?.textContent.includes('cannot lose this'))
  resume.click()
  expect(view.draftHost.querySelector('textarea')?.value === saved.text && view.draftHost.textContent.includes('before.png'), 'missing-file text and attachment reopen in the detached editor')
  expect(!view.notes.hold('toggle'), 'a stored detached draft survives leaving review')
  view.notes.dispose()
  view = await open([file])
  expect(view.draftHost.querySelector('textarea')?.value === saved.text && view.draftHost.textContent.includes('Select new lines'), 'changed lines in the selected file reopen the preserved input for reanchoring')
  view.notes.buttons[0].click()
  await wait(() => document.querySelector('.popover')?.textContent.includes('cannot lose this'))
  ;[...document.querySelectorAll('.popover .notes-item button')].find((b) => b.closest('.notes-item').textContent.includes('cannot lose this')).click()
  view.select(2)
  const rebound = records().find((d) => d.key === saved.key)
  expect(rebound?.anchor.quote === 'more' && rebound.images[0].id === withImage.images[0].id && rebound.text === saved.text, 'reanchoring retains the record, text, and attachment')
  expect(records().some((d) => d.key === ambiguous.key) && records().some((d) => d.key === old[0].key), 'reanchoring leaves other drafts untouched')
  expect(writes === 0, 'restoring/reanchoring a draft never sends or saves a note')
  await wait(() => paths?.paths?.includes(file.path) && paths.images?.includes(withImage.images[0].id))
  view.notes.dispose()
  const later = {...file, newBlob: 'c'.repeat(40), to: 'd'.repeat(40)}
  place = (d) => d.branch === branch ? {branch, path: later.path, at: {...d.anchor, start:{line:1,col:0}, end:{line:1,col:4}, blob:later.newBlob, rev:later.to}} : {branch:d.branch}
  view = await open([later])
  const moved = document.querySelector('.d-notes textarea')
  expect(moved?.value === saved.text && !view.draftHost.textContent, 'a uniquely relocated draft returns to the matching inline editor')
  expect(records().find((d) => d.key === saved.key)?.anchor.quote === 'more', 'relocation preserves the original anchor for future revisions')
  view.notes.dispose()
}
run().then(() => 'ok', (error) => String(error.stack)).then((body) => fetch('/result', {method: 'POST', body}))
